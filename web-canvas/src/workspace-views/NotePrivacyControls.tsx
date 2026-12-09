import { useEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from 'react';
import type { NoteBlock } from '../bridge-client/types';
import {
  parsePrivateNoteIds, privateBlockIds, privateNoteKey, PRIVATE_NOTES_CHANGED, readPrivateNoteSnapshot, setPrivateNote,
} from '../shared/notePrivacy';
import { CustomButton, useToast } from '../ui-primitives';
import './notePrivacy.css';

const unreadable = Symbol('unreadable');

export function usePrivateNotes(lectureId: string | null | undefined, blocks: readonly NoteBlock[]) {
  const snapshot = useSyncExternalStore(
    (notify) => {
      const onStorage = (event: StorageEvent) => {
        if (!event.key || lectureId && event.key === privateNoteKey(lectureId)) notify();
      };
      window.addEventListener('storage', onStorage);
      window.addEventListener(PRIVATE_NOTES_CHANGED, notify);
      return () => {
        window.removeEventListener('storage', onStorage);
        window.removeEventListener(PRIVATE_NOTES_CHANGED, notify);
      };
    },
    () => {
      try { return readPrivateNoteSnapshot(lectureId); } catch { return unreadable; }
    },
    () => null,
  );
  return useMemo(() => {
    try {
      if (snapshot === unreadable) throw new Error('Private note settings are unavailable');
      return { ids: privateBlockIds(blocks, parsePrivateNoteIds(snapshot)), unavailable: false };
    } catch {
      return { ids: new Set(blocks.map(({ id }) => id)), unavailable: true };
    }
  }, [blocks, snapshot]);
}

export function NotePrivacyControls({ lectureId, blocks, children }: {
  lectureId: string | null;
  blocks: readonly NoteBlock[];
  children: ReactNode;
}) {
  const host = useRef<HTMLDivElement>(null);
  const { pushToast } = useToast();
  const { ids, unavailable } = usePrivateNotes(lectureId, blocks);
  const visibleBlocks = blocks.filter(({ status, type }) => status !== 'retracted' && type !== 'divider');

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
      const selection = window.getSelection();
      const ranges = selection && !selection.isCollapsed
        ? Array.from({ length: selection.rangeCount }, (_, index) => selection.getRangeAt(index)) : [];
      const nodes = Array.from(host.current?.querySelectorAll<HTMLElement>('[data-block-id]') ?? []);
      const isPrivate = (node: HTMLElement) => ids.has(node.dataset.blockId ?? '');
      const target = event.target instanceof Element
        ? event.target.closest<HTMLElement>('[data-block-id]') : null;
      const insidePrivate = target && host.current?.contains(target) && isPrivate(target);
      if (!insidePrivate && !nodes.some((node) => isPrivate(node) && ranges.some((range) => range.intersectsNode(node)))) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.type === 'copy' && !insidePrivate) {
        const chunks: string[] = [];
        for (const range of ranges) {
          for (const node of nodes) {
            if (isPrivate(node) || !range.intersectsNode(node)) continue;
            const clipped = document.createRange();
            clipped.selectNodeContents(node);
            if (range.compareBoundaryPoints(Range.START_TO_START, clipped) > 0) {
              clipped.setStart(range.startContainer, range.startOffset);
            }
            if (range.compareBoundaryPoints(Range.END_TO_END, clipped) < 0) {
              clipped.setEnd(range.endContainer, range.endOffset);
            }
            if (!clipped.collapsed) chunks.push(clipped.toString());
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
        <details className="mx-4 mt-2 rounded-lg border border-[var(--border-subtle)] px-3">
          <summary className="flex min-h-[44px] cursor-pointer items-center text-sm font-medium">
            Private Notes{ids.size ? ` (${visibleBlocks.filter(({ id }) => ids.has(id)).length})` : ''}
          </summary>
          <div className="max-h-52 overflow-y-auto pb-2">
            {unavailable ? <p role="status" className="text-sm">Private note settings are unavailable.</p> : visibleBlocks.map((block, index) => (
              <div key={block.id} className="flex min-h-[48px] items-center justify-between gap-2 border-t border-[var(--border-subtle)]">
                <span className="min-w-0 truncate text-sm">{ids.has(block.id) ? `Private note ${index + 1}` : block.contentMd.trim().slice(0, 100) || `Note ${index + 1}`}</span>
                <CustomButton variant="secondary" size="sm" aria-label={`${ids.has(block.id) ? 'Make public' : 'Make private'}, note ${index + 1}`}
                  onClick={() => {
                    try { setPrivateNote(lectureId, block.id, !ids.has(block.id)); }
                    catch { pushToast({ kind: 'error', title: 'Could not save privacy setting' }); }
                  }}>
                  {ids.has(block.id) ? 'Make public' : 'Make private'}
                </CustomButton>
              </div>
            ))}
          </div>
        </details>
      ) : null}
      {children}
    </div>
  );
}

export function RecordingNotice() {
  const { pushToast } = useToast();
  return (
    <CustomButton variant="secondary" size="sm" onClick={async () => {
      try {
        await navigator.clipboard.writeText('I’m recording this meeting to help prepare the notes. Please let me know if you’d prefer that I pause the recording.');
        pushToast({ kind: 'success', title: 'Recording notice copied' });
      } catch {
        pushToast({ kind: 'error', title: 'Could not copy recording notice' });
      }
    }}>Copy recording notice</CustomButton>
  );
}
