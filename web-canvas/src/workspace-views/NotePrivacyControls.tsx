import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { NoteBlock, SearchHit } from '../bridge-client/types';
import { PrivateBlockIds } from '../living-editor/privateBlockIds';
import { stripMarkdownForPreview } from '../shared/markdownText';
import {
  parsePrivateNoteSettings, privateBlockIds, privateNoteKey, PRIVATE_NOTES_CHANGED, readPrivateNoteSnapshot, readPrivateSearchMarkers, setPrivateNote,
} from '../shared/notePrivacy';
import { getVisualBlockKind } from '../shared/noteFormatting';
import { CustomButton, Icon, useToast } from '../ui-primitives';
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

export function NotePrivacyControls({ lectureId, blocks, children }: {
  lectureId: string | null;
  blocks: readonly NoteBlock[];
  children: ReactNode;
}) {
  const host = useRef<HTMLDivElement>(null);
  const controlsRef = useRef<HTMLDivElement>(null);
  const toggleBtnRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const { pushToast } = useToast();
  const { ids, unavailable } = usePrivateNotes(lectureId, blocks);
  const [expanded, setExpanded] = useState(false);
  const visibleBlocks = blocks.filter(({ status, type }) => status !== 'retracted' && type !== 'divider');
  const showControls = Boolean(lectureId && visibleBlocks.length);
  const privateCount = ids.size ? visibleBlocks.filter(({ id }) => ids.has(id)).length : 0;

  useEffect(() => {
    setExpanded(false);
  }, [lectureId]);

  useEffect(() => {
    if (!showControls) {
      setExpanded(false);
    }
  }, [showControls]);

  useEffect(() => {
    if (!expanded || !showControls) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && !controlsRef.current?.contains(target)) {
        setExpanded(false);
      }
    };
    const handleFocusIn = (event: FocusEvent) => {
      const target = event.target as Node | null;
      if (target && !controlsRef.current?.contains(target)) {
        setExpanded(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (document.querySelector('[role="dialog"], [role="alertdialog"], [data-vn-floating="true"]')) {
        return;
      }
      const focusInside = Boolean(
        document.activeElement && controlsRef.current?.contains(document.activeElement),
      );
      event.preventDefault();
      setExpanded(false);
      if (focusInside) {
        toggleBtnRef.current?.focus();
      }
    };
    window.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('focusin', handleFocusIn);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('focusin', handleFocusIn);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [expanded, showControls]);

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
      {lectureId && visibleBlocks.length ? (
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
                  <span>Private Notes{privateCount ? ` (${privateCount})` : ''}</span>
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
                    Private notes stay out of note copies, exports and shares on this device. AI can still use them when processing notes.
                  </p>
                  {unavailable ? (
                    <p role="status" className="text-sm">Private note settings are unavailable.</p>
                  ) : visibleBlocks.map((block, index) => (
                    <div
                      key={block.id}
                      className="flex min-h-[48px] items-center justify-between gap-2 border-t border-[var(--border-subtle)]"
                    >
                      <span className="min-w-0 truncate text-sm">
                        {ids.has(block.id) ? `Private note ${index + 1}` : notePreview(block, index)}
                      </span>
                      <CustomButton
                        variant="secondary"
                        size="sm"
                        aria-label={`${ids.has(block.id) ? 'Make public' : 'Make private'}, note ${index + 1}`}
                        onClick={async () => {
                          try { await setPrivateNote(lectureId, block.id, !ids.has(block.id)); }
                          catch { pushToast({ kind: 'error', title: 'Could not save privacy setting' }); }
                        }}
                      >
                        {ids.has(block.id) ? 'Make public' : 'Make private'}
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

export function RecordingNotice({ className }: { className?: string } = {}) {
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
      Copy recording notice
    </CustomButton>
  );
}
