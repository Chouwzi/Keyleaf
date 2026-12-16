import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { NoteBlock, SearchHit } from '../bridge-client/types';
import { PrivateBlockIds } from '../living-editor/privateBlockIds';
import { stripMarkdownForPreview } from '../shared/markdownText';
import {
  parsePrivateNoteSettings, privateBlockIds, privateNoteKey, PRIVATE_NOTES_CHANGED, readPrivateNoteSnapshot, readPrivateSearchMarkers, setPrivateNote,
} from '../shared/notePrivacy';
import { getVisualBlockKind } from '../shared/noteFormatting';
import { useI18n } from '../i18n';
import { CustomButton, Icon, useToast } from '../ui-primitives';
import { useDismissibleDisclosure } from './useDismissibleDisclosure';
import './notePrivacy.css';

const unreadable = Symbol('unreadable');
const noPrivateNotes = { ids: new Set<string>(), unavailable: false };

function subscribeToPrivacyChanges(notify: () => void, includesKey: (key: string) => boolean) {
  const onStorage = (event: StorageEvent) => {
    if (!event.key || includesKey(event.key)) notify();
  };
  window.addEventListener('storage', onStorage);
  window.addEventListener(PRIVATE_NOTES_CHANGED, notify);
  return () => {
    window.removeEventListener('storage', onStorage);
    window.removeEventListener(PRIVATE_NOTES_CHANGED, notify);
  };
}

export function usePrivateNotes(lectureId: string | null | undefined, blocks: readonly NoteBlock[]) {
  const snapshot = useSyncExternalStore(
    useCallback((notify) => subscribeToPrivacyChanges(notify, (key) => Boolean(lectureId && key === privateNoteKey(lectureId))), [lectureId]),
    () => {
      try { return readPrivateNoteSnapshot(lectureId); } catch { return unreadable; }
    },
    () => null,
  );
  const settings = useMemo(() => {
    try {
      return snapshot === unreadable ? null : parsePrivateNoteSettings(snapshot);
    } catch {
      return null;
    }
  }, [snapshot]);
  return useMemo(() => {
    if (!settings) return { ids: new Set(blocks.map(({ id }) => id)), unavailable: true };
    if (!settings.marked.size) return noPrivateNotes;
    return { ids: privateBlockIds(blocks, settings.marked, settings.publicIds), unavailable: false };
  }, [blocks, settings]);
}

export function usePublicSearchHits(hits: readonly SearchHit[], activeBlocks: readonly NoteBlock[]) {
  const activeLectureId = activeBlocks[0]?.lectureId;
  const { ids: activePrivateIds } = usePrivateNotes(activeLectureId, activeBlocks);
  const lectureIds = useMemo(() => [...new Set(hits.map(({ lectureId }) => lectureId))], [hits]);
  const snapshot = useSyncExternalStore(
    useCallback((notify) => {
      const keys = new Set(lectureIds.map(privateNoteKey));
      return subscribeToPrivacyChanges(notify, (key) => keys.has(key));
    }, [lectureIds]),
    () => JSON.stringify(lectureIds.map(readPrivateSearchMarkers)),
    () => '[]',
  );
  const publicHits = useMemo(() => {
    const marked = JSON.parse(snapshot) as (string[] | null)[];
    const privacyByLecture = new Map(lectureIds.map((id, index) => [id, marked[index] && new Set(marked[index])]));
    return hits.filter(({ lectureId, blockId }) => {
      const ids = privacyByLecture.get(lectureId);
      if (!ids || ids.has(blockId)) return false;
      // An inactive lecture's search hits do not carry replacement history.
      return lectureId === activeLectureId ? !activePrivateIds.has(blockId) : ids.size === 0;
    });
  }, [hits, lectureIds, snapshot, activeLectureId, activePrivateIds]);
  return { publicHits, activePrivateIds };
}

const MAX_PREVIEW_SOURCE_CHARS = 500;
const MAX_PREVIEW_DISPLAY_CHARS = 160;

function notePreview(block: NoteBlock, index: number): string {
  const visual = getVisualBlockKind(block);
  if (visual) return visual === 'svg' ? 'Diagram' : 'Chart';
  if (block.type === 'code') return 'Code block';
  if (block.type === 'math') return 'Math formula';
  const boundedSource = block.contentMd.slice(0, MAX_PREVIEW_SOURCE_CHARS);
  const cleaned = stripMarkdownForPreview(boundedSource)
    .replace(/\\([{}])/g, '$1')
    .slice(0, MAX_PREVIEW_DISPLAY_CHARS)
    .trim();
  return cleaned || `Note ${index + 1}`;
}

export function NotePrivacyControls({
  lectureId,
  blocks,
  showInlineControls = true,
  children,
}: {
  lectureId: string | null;
  blocks: readonly NoteBlock[];
  showInlineControls?: boolean;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const host = useRef<HTMLDivElement>(null);
  const controlsRef = useRef<HTMLDivElement>(null);
  const toggleBtnRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const { pushToast } = useToast();
  const { ids, unavailable } = usePrivateNotes(lectureId, blocks);
  const visibleBlocks = blocks.filter(({ status, type }) => status !== 'retracted' && type !== 'divider');
  const showControls = Boolean(showInlineControls && lectureId && visibleBlocks.length);
  const privateCount = ids.size ? visibleBlocks.filter(({ id }) => ids.has(id)).length : 0;
  const { expanded, setExpanded } = useDismissibleDisclosure({
    containerRef: controlsRef,
    toggleBtnRef,
    enabled: showControls,
    resetKey: lectureId,
  });

  useEffect(() => {
    const root = host.current;
    if (!root) return;
    const update = () => {
      for (const node of root.querySelectorAll<HTMLElement>('[data-block-id]')) {
        node.toggleAttribute('data-private-note', ids.has(node.dataset.blockId ?? ''));
      }
    };
    update();
    const observer = new MutationObserver(update);
    observer.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-block-id'] });
    return () => observer.disconnect();
  }, [ids]);

  useEffect(() => {
    if (!ids.size) return;
    const protectSelection = (event: Event) => {
      const root = host.current;
      if (!root) return;
      const eventTarget = event.target;
      const parent = eventTarget instanceof Node ? eventTarget.parentElement : null;
      const target = eventTarget instanceof Element ? eventTarget : parent;
      const targetBlock = target?.closest<HTMLElement>('[data-block-id]');
      const insidePrivate = Boolean(target?.closest('.vn-private-note-surface')
        || targetBlock && root.contains(targetBlock) && ids.has(targetBlock.dataset.blockId ?? ''));
      const textField = target?.closest('input, textarea');
      if (!insidePrivate && textField) return;
      const selection = window.getSelection();
      const ranges = selection && !selection.isCollapsed
        ? Array.from({ length: selection.rangeCount }, (_, index) => selection.getRangeAt(index)) : [];
      const nodes = Array.from(root.querySelectorAll<HTMLElement>('[data-block-id]'));
      const isPrivate = (node: HTMLElement) => ids.has(node.dataset.blockId ?? '');
      const protectedNodes = [
        ...nodes.filter(isPrivate),
        ...document.querySelectorAll('.vn-private-note-surface'),
      ];
      if (!insidePrivate && !protectedNodes.some((node) => ranges.some((range) => range.intersectsNode(node)))) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.type === 'copy' && !textField) {
        const chunks: string[] = [];
        for (const range of ranges) {
          for (const node of nodes) {
            const content = node.querySelector(':scope > .vn-block-content');
            if (isPrivate(node) || !content || !range.intersectsNode(content)) continue;
            const clipped = document.createRange();
            clipped.selectNodeContents(content);
            if (range.compareBoundaryPoints(Range.START_TO_START, clipped) > 0) {
              clipped.setStart(range.startContainer, range.startOffset);
            }
            if (range.compareBoundaryPoints(Range.END_TO_END, clipped) < 0) {
              clipped.setEnd(range.endContainer, range.endOffset);
            }
            if (!clipped.collapsed) {
              const fragment = clipped.cloneContents();
              fragment.querySelectorAll('button, [role="group"], .vn-ts-chip').forEach((chrome) => chrome.remove());
              if (fragment.textContent) chunks.push(fragment.textContent);
            }
          }
        }
        if (chunks.length) (event as ClipboardEvent).clipboardData?.setData('text/plain', chunks.join('\n'));
      }
      pushToast({ kind: 'info', title: 'Private note excluded' });
    };
    for (const event of ['copy', 'cut', 'dragstart']) document.addEventListener(event, protectSelection, true);
    return () => {
      for (const event of ['copy', 'cut', 'dragstart']) document.removeEventListener(event, protectSelection, true);
    };
  }, [ids, pushToast]);

  return (
    <div
      ref={host}
      className="vn-private-notes flex min-h-0 flex-1 flex-col"
    >
      {showControls && lectureId ? (
        <div ref={controlsRef} data-private-note-controls className="relative w-full shrink-0">
          <div className="w-full overflow-hidden pt-2 pb-1.5 [scrollbar-gutter:stable_both-edges]">
            <div className="mx-auto w-full max-w-[72ch] px-5 min-[960px]:max-w-[760px] min-[960px]:px-10">
              <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-canvas)]">
                <button
                  ref={toggleBtnRef}
                  type="button"
                  aria-expanded={expanded}
                  aria-controls={expanded ? panelId : undefined}
                  onClick={() => setExpanded((open) => !open)}
                  className="flex min-h-[44px] w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-3 text-sm font-medium"
                >
                  <span>{t('notePrivacy.title')}{privateCount ? ` (${privateCount})` : ''}</span>
                  <Icon
                    name="chevron-down"
                    aria-hidden="true"
                    size={16}
                    className={`shrink-0 text-[var(--text-secondary)] motion-safe:transition-transform motion-safe:duration-150${expanded ? ' rotate-180' : ''}`}
                  />
                </button>
              </div>
            </div>
          </div>
          {expanded ? (
            <div className="pointer-events-none absolute left-0 right-0 top-full z-[var(--z-popover)] overflow-hidden pt-1 pb-4 [scrollbar-gutter:stable_both-edges]">
              <div className="mx-auto w-full max-w-[72ch] px-5 min-[960px]:max-w-[760px] min-[960px]:px-10">
                <div
                  id={panelId}
                  data-placement="bottom"
                  className="kl-popover-enter kl-scroll-subtle pointer-events-auto max-h-[min(45dvh,260px)] overflow-y-auto overscroll-contain rounded-xl border border-[var(--border-hairline)] bg-[var(--bg-elevated)] px-3 py-2.5 shadow-[var(--shadow-float)]"
                >
                  <p className="m-0 pb-2 text-xs leading-[1.45] text-[var(--text-secondary)]">
                    {t('notePrivacy.description')}
                  </p>
                  {unavailable ? (
                    <p role="status" className="text-sm">{t('notePrivacy.unavailable')}</p>
                  ) : visibleBlocks.map((block, index) => (
                    <div
                      key={block.id}
                      className="flex min-h-[48px] items-center justify-between gap-2 border-t border-[var(--border-subtle)]"
                    >
                      <span className="min-w-0 truncate text-sm">
                        {ids.has(block.id) ? t('notePrivacy.privateNoteItem', { index: index + 1 }) : notePreview(block, index)}
                      </span>
                      <CustomButton
                        variant="secondary"
                        size="sm"
                        aria-label={`${ids.has(block.id) ? t('notePrivacy.makePublic') : t('notePrivacy.makePrivate')}, note ${index + 1}`}
                        onClick={async () => {
                          try { await setPrivateNote(lectureId, block.id, !ids.has(block.id)); }
                          catch { pushToast({ kind: 'error', title: 'Could not save privacy setting' }); }
                        }}
                      >
                        {ids.has(block.id) ? t('notePrivacy.makePublic') : t('notePrivacy.makePrivate')}
                      </CustomButton>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
      <PrivateBlockIds.Provider value={ids}>{children}</PrivateBlockIds.Provider>
    </div>
  );
}

export interface NotePrivacyToolProps {
  lectureId: string | null;
  blocks: readonly NoteBlock[];
  expanded?: boolean;
  onExpandedChange?: (open: boolean) => void;
}

export function NotePrivacyTool({
  lectureId,
  blocks,
  expanded: controlledExpanded,
  onExpandedChange,
}: NotePrivacyToolProps) {
  const { t } = useI18n();
  const { pushToast } = useToast();
  const controlsRef = useRef<HTMLDivElement>(null);
  const toggleBtnRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const [internalExpanded, setInternalExpanded] = useState(false);
  const isExpanded = controlledExpanded ?? internalExpanded;
  const onExpandedChangeRef = useRef(onExpandedChange);
  onExpandedChangeRef.current = onExpandedChange;
  const setIsExpanded = useCallback((next: boolean) => {
    if (onExpandedChangeRef.current) {
      onExpandedChangeRef.current(next);
    } else {
      setInternalExpanded(next);
    }
  }, []);

  const { ids, unavailable } = usePrivateNotes(lectureId, blocks);
  const visibleBlocks = blocks.filter(({ status, type }) => status !== 'retracted' && type !== 'divider');
  const privateCount = ids.size ? visibleBlocks.filter(({ id }) => ids.has(id)).length : 0;
  const enabled = Boolean(lectureId && visibleBlocks.length > 0);
  const prevLectureIdRef = useRef(lectureId);

  useEffect(() => {
    if (prevLectureIdRef.current !== lectureId) {
      prevLectureIdRef.current = lectureId;
      setIsExpanded(false);
    }
  }, [lectureId, setIsExpanded]);

  useEffect(() => {
    if (!enabled && isExpanded) {
      setIsExpanded(false);
    }
  }, [enabled, isExpanded, setIsExpanded]);

  useEffect(() => {
    if (!isExpanded || !enabled) return;
    const isInsideForeignModal = (target: Node | null): boolean => {
      if (!(target instanceof Element)) return false;
      const modal = target.closest('[role="dialog"], [role="alertdialog"]');
      return Boolean(modal && controlsRef.current && !modal.contains(controlsRef.current));
    };
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target || controlsRef.current?.contains(target) || isInsideForeignModal(target)) return;
      setIsExpanded(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      const openDialog = document.querySelector('[role="dialog"], [role="alertdialog"]');
      if (openDialog && controlsRef.current && !openDialog.contains(controlsRef.current)) return;
      event.preventDefault();
      event.stopPropagation();
      setIsExpanded(false);
      toggleBtnRef.current?.focus();
    };
    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [enabled, isExpanded, setIsExpanded]);

  if (!enabled || !lectureId) return null;

  return (
    <div ref={controlsRef} data-private-note-controls className="min-w-0">
      <button
        ref={toggleBtnRef}
        type="button"
        aria-expanded={isExpanded}
        aria-controls={isExpanded ? panelId : undefined}
        onClick={() => setIsExpanded(!isExpanded)}
        className="flex min-h-[44px] w-full cursor-pointer items-center justify-between gap-1.5 rounded-[12px] px-2.5 text-left text-[12.5px] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)]"
        style={{
          backgroundColor: isExpanded ? 'var(--accent-soft)' : 'var(--bg-card)',
          color: isExpanded ? 'var(--accent-text)' : 'var(--text-primary)',
          border: `1px solid ${isExpanded ? 'var(--accent-surface-border)' : 'var(--border-hairline)'}`,
        }}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <Icon
            name="lock"
            size={14}
            className="shrink-0"
            style={{ color: isExpanded ? 'var(--accent-text)' : 'var(--text-secondary)' }}
          />
          <span className="truncate">{t('notePrivacy.title')}</span>
        </span>
        <span className="flex shrink-0 items-center gap-1">
          {privateCount > 0 ? (
            <span
              className="rounded-full px-1.5 py-0.5 text-[11px] font-semibold tabular-nums"
              style={{
                backgroundColor: isExpanded ? 'var(--bg-elevated)' : 'var(--bg-subtle)',
                color: isExpanded ? 'var(--accent-text)' : 'var(--text-secondary)',
              }}
            >
              {privateCount}
            </span>
          ) : null}
          <Icon
            name="chevron-down"
            aria-hidden="true"
            size={14}
            className={`shrink-0 motion-safe:transition-transform motion-safe:duration-150 ${isExpanded ? 'rotate-180' : ''}`}
            style={{ color: isExpanded ? 'var(--accent-text)' : 'var(--text-secondary)' }}
          />
        </span>
      </button>
      {isExpanded ? (
        <div
          id={panelId}
          data-placement="bottom"
          className="kl-scroll-subtle absolute left-0 right-0 top-full mt-1.5 max-h-[min(52dvh,360px)] overflow-y-auto overscroll-contain rounded-[14px] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] p-3 shadow-[var(--shadow-popover)]"
          style={{ zIndex: 'var(--z-popover)' }}
        >
          <p className="m-0 pb-2 text-xs leading-[1.45] text-[var(--text-secondary)]">
            {t('notePrivacy.description')}
          </p>
          {unavailable ? (
            <p role="status" className="text-sm">{t('notePrivacy.unavailable')}</p>
          ) : (
            visibleBlocks.map((block, index) => (
              <div
                key={block.id}
                className="flex min-h-[48px] items-center justify-between gap-2 border-t border-[var(--border-subtle)]"
              >
                <span className="min-w-0 truncate text-sm">
                  {ids.has(block.id)
                    ? t('notePrivacy.privateNoteItem', { index: index + 1 })
                    : notePreview(block, index)}
                </span>
                <CustomButton
                  variant="secondary"
                  size="sm"
                  aria-label={`${ids.has(block.id) ? t('notePrivacy.makePublic') : t('notePrivacy.makePrivate')}, note ${index + 1}`}
                  onClick={async () => {
                    try {
                      await setPrivateNote(lectureId, block.id, !ids.has(block.id));
                    } catch {
                      pushToast({ kind: 'error', title: 'Could not save privacy setting' });
                    }
                  }}
                >
                  {ids.has(block.id) ? t('notePrivacy.makePublic') : t('notePrivacy.makePrivate')}
                </CustomButton>
              </div>
            ))
          )}
        </div>
      ) : null}
    </div>
  );
}

export function RecordingNotice({ className }: { className?: string } = {}) {
  const { t } = useI18n();
  const { pushToast } = useToast();
  return (
    <CustomButton
      variant="secondary"
      size="sm"
      className={className}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText('I’m recording this meeting to help prepare the notes. Please let me know if you’d prefer that I pause the recording.');
          pushToast({ kind: 'success', title: 'Recording notice copied' });
        } catch {
          pushToast({ kind: 'error', title: 'Could not copy recording notice' });
        }
      }}
    >
      {t('notePrivacy.copyRecordingNotice')}
    </CustomButton>
  );
}
