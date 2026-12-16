import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react';
import type { NoteBlock } from '../bridge-client/types';
import { useI18n } from '../i18n';
import { Icon, Tooltip } from '../ui-primitives';

export type SessionFindBarProps = Readonly<{
  open: boolean;
  isCompact: boolean;
  lectureId: string | null;
  blocks: readonly NoteBlock[];
  containerRef: RefObject<HTMLElement | null>;
  focusNonce: number;
  onClose: () => void;
}>;

/**
 * Case-insensitive + Vietnamese diacritic-insensitive normalizer so queries such as
 * "duong di" match "đường đi" and "Đường đi".
 */
export function normalizeFindText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase();
}

export function matchBlocksByQuery(
  blocks: readonly NoteBlock[],
  query: string,
  domTextByBlockId?: ReadonlyMap<string, string>,
): string[] {
  const normalizedQuery = normalizeFindText(query.trim());
  if (!normalizedQuery) return [];
  const matched: string[] = [];
  for (const block of blocks) {
    if (block.status === 'retracted' || block.type === 'divider') continue;
    const domText = domTextByBlockId?.get(block.id) ?? '';
    const haystack = normalizeFindText(`${domText} ${block.contentMd}`);
    if (haystack.includes(normalizedQuery)) {
      matched.push(block.id);
    }
  }
  return matched;
}

function clearFindHighlightClasses(root: HTMLElement | null): void {
  if (!root) return;
  const highlighted = root.querySelectorAll<HTMLElement>('.vn-find-match, .vn-find-active');
  for (const el of highlighted) {
    el.classList.remove('vn-find-match', 'vn-find-active');
  }
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function SessionFindBar({
  open,
  isCompact,
  lectureId,
  blocks,
  containerRef,
  focusNonce,
  onClose,
}: SessionFindBarProps) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);

  // Capture trigger focus on closed -> open transition; clear query on close.
  useLayoutEffect(() => {
    if (open && !wasOpenRef.current) {
      previousFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    if (!open && wasOpenRef.current) {
      setQuery('');
      setActiveIndex(0);
      clearFindHighlightClasses(containerRef.current);
    }
    wasOpenRef.current = open;
  }, [open, containerRef]);

  // Reset find query whenever the active lecture switches.
  useEffect(() => {
    setQuery('');
    setActiveIndex(0);
    clearFindHighlightClasses(containerRef.current);
  }, [lectureId, containerRef]);

  // Focus and select query input whenever opened or re-invoked via Ctrl+F / Cmd+F.
  useEffect(() => {
    if (!open) return;
    const focusInput = () => {
      const input = inputRef.current;
      if (!input) return;
      input.focus();
      input.select();
    };
    focusInput();
    if (typeof requestAnimationFrame !== 'function') return;
    const raf = requestAnimationFrame(focusInput);
    return () => cancelAnimationFrame(raf);
  }, [open, focusNonce]);

  // Compute matching block IDs across all visible lecture blocks (enriched with live DOM text
  // so plain text, headings, callouts, code, math, tables, and unsaved live edits all match).
  const matchedBlockIds = useMemo(() => {
    if (!open || query.trim().length === 0) return [];
    const root = containerRef.current;
    const domTextByBlockId = new Map<string, string>();
    if (root) {
      for (const el of root.querySelectorAll<HTMLElement>('.vn-block[data-block-id]')) {
        const blockId = el.getAttribute('data-block-id');
        if (!blockId) continue;
        const contentEl = el.querySelector<HTMLElement>('.vn-block-content');
        domTextByBlockId.set(blockId, (contentEl ?? el).textContent ?? '');
      }
    }
    return matchBlocksByQuery(blocks, query, domTextByBlockId);
  }, [open, query, blocks, containerRef]);

  // Clamp activeIndex whenever match count changes.
  useEffect(() => {
    setActiveIndex((prev) => {
      if (matchedBlockIds.length === 0) return 0;
      return prev >= matchedBlockIds.length ? 0 : prev;
    });
  }, [matchedBlockIds]);

  const safeActiveIndex =
    matchedBlockIds.length > 0 ? Math.min(activeIndex, matchedBlockIds.length - 1) : 0;
  const activeBlockId = matchedBlockIds[safeActiveIndex] ?? null;

  // Apply calm Apple highlight washes and scroll active match into view.
  useEffect(() => {
    const root = containerRef.current;
    clearFindHighlightClasses(root);
    if (!open || !root || matchedBlockIds.length === 0) return;

    const matchSet = new Set(matchedBlockIds);
    let activeEl: HTMLElement | null = null;
    for (const el of root.querySelectorAll<HTMLElement>('.vn-block[data-block-id]')) {
      const id = el.getAttribute('data-block-id');
      if (!id || !matchSet.has(id)) continue;
      el.classList.add('vn-find-match');
      if (id === activeBlockId) {
        el.classList.add('vn-find-active');
        activeEl = el;
      }
    }

    if (activeEl && typeof activeEl.scrollIntoView === 'function') {
      activeEl.scrollIntoView({
        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
        block: 'center',
      });
    }

    return () => {
      clearFindHighlightClasses(root);
    };
  }, [open, matchedBlockIds, activeBlockId, containerRef]);

  const handleClose = useCallback(() => {
    clearFindHighlightClasses(containerRef.current);
    onClose();
    const prev = previousFocusRef.current;
    previousFocusRef.current = null;
    if (prev && prev.isConnected) {
      prev.focus();
    }
  }, [containerRef, onClose]);

  const handleStep = useCallback(
    (delta: 1 | -1) => {
      if (matchedBlockIds.length === 0) return;
      setActiveIndex((prev) => (prev + delta + matchedBlockIds.length) % matchedBlockIds.length);
    },
    [matchedBlockIds.length],
  );

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      handleClose();
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      handleStep(event.shiftKey ? -1 : 1);
    }
  };

  if (!open) return null;

  const trimmed = query.trim();
  const hasMatches = matchedBlockIds.length > 0;
  let countLabel = '';
  if (hasMatches) {
    countLabel = `${safeActiveIndex + 1} / ${matchedBlockIds.length}`;
  } else if (trimmed.length > 0) {
    countLabel = '0 / 0';
  }

  return (
    <div
      role="search"
      aria-label={t('sessionFind.label')}
      data-testid="session-find-bar"
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          handleClose();
        }
      }}
      className={
        isCompact
          ? 'absolute inset-x-3 top-[58px] flex items-center gap-1 rounded-[14px] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] p-1.5 shadow-[var(--shadow-popover)]'
          : 'absolute right-4 top-3 flex w-[min(392px,calc(100%-32px))] items-center gap-1 rounded-[14px] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] p-1.5 shadow-[var(--shadow-popover)]'
      }
      style={{ zIndex: 'var(--z-popover)' }}
    >
      <div className="kl-focus-ring flex min-w-0 flex-1 items-center gap-1.5 rounded-[8px] border border-transparent pl-2 pr-0.5">
        <Icon
          name="search"
          size={15}
          aria-hidden="true"
          className="shrink-0"
          style={{ color: trimmed.length > 0 ? 'var(--accent-text)' : 'var(--text-muted)' }}
        />
        <input
          ref={inputRef}
          type="text"
          data-testid="session-find-input"
          aria-label={t('sessionFind.placeholder')}
          placeholder={t('sessionFind.placeholder')}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActiveIndex(0);
          }}
          onKeyDown={handleInputKeyDown}
          className="kl-input-bare -my-1.5 h-[44px] min-h-[44px] min-w-0 flex-1 bg-transparent py-[11px] text-[16px] leading-[22px] outline-none placeholder:text-[var(--text-muted)] min-[960px]:text-[13.5px]"
          style={{ color: 'var(--text-primary)' }}
        />
        {query.length > 0 ? (
          <button
            type="button"
            data-testid="session-find-clear"
            aria-label={t('sessionFind.clear')}
            onClick={() => {
              setQuery('');
              setActiveIndex(0);
              inputRef.current?.focus();
            }}
            className="group -my-1.5 -mx-1 inline-flex size-[44px] min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0 focus-visible:outline-none"
            style={{ color: 'var(--text-secondary)' }}
          >
            <span className="inline-flex size-[28px] items-center justify-center rounded-full transition-colors duration-150 hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-1 group-focus-visible:outline-[var(--accent-text)]">
              <Icon name="x" size={13} />
            </span>
          </button>
        ) : null}
      </div>

      {countLabel ? (
        <span
          data-testid="session-find-count"
          aria-live="polite"
          className="shrink-0 px-1 font-mono text-[12px] font-medium tabular-nums"
          style={{
            color: hasMatches ? 'var(--text-secondary)' : 'var(--danger-text)',
          }}
        >
          {countLabel}
        </span>
      ) : null}

      <span
        aria-hidden="true"
        className="h-4 w-px shrink-0 bg-[var(--border-hairline)]"
      />

      <div className="flex shrink-0 items-center gap-0.5">
        <Tooltip content={t('sessionFind.previous')} placement="bottom">
          <button
            type="button"
            data-testid="session-find-prev"
            aria-label={t('sessionFind.previous')}
            disabled={!hasMatches}
            onClick={() => handleStep(-1)}
            className="group -my-1.5 -mx-1 inline-flex size-[44px] min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-40"
            style={{ color: 'var(--text-secondary)' }}
          >
            <span className="inline-flex size-[32px] items-center justify-center rounded-[8px] transition-colors duration-150 hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-1 group-focus-visible:outline-[var(--accent-text)]">
              <Icon name="arrow-up" size={14} />
            </span>
          </button>
        </Tooltip>

        <Tooltip content={t('sessionFind.next')} placement="bottom">
          <button
            type="button"
            data-testid="session-find-next"
            aria-label={t('sessionFind.next')}
            disabled={!hasMatches}
            onClick={() => handleStep(1)}
            className="group -my-1.5 -mx-1 inline-flex size-[44px] min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-40"
            style={{ color: 'var(--text-secondary)' }}
          >
            <span className="inline-flex size-[32px] items-center justify-center rounded-[8px] transition-colors duration-150 hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-1 group-focus-visible:outline-[var(--accent-text)]">
              <Icon name="arrow-down" size={14} />
            </span>
          </button>
        </Tooltip>

        <Tooltip content={t('sessionFind.close')} placement="bottom">
          <button
            type="button"
            data-testid="session-find-close"
            aria-label={t('sessionFind.close')}
            onClick={handleClose}
            className="group -my-1.5 -mx-1 inline-flex size-[44px] min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0 focus-visible:outline-none"
            style={{ color: 'var(--text-secondary)' }}
          >
            <span className="inline-flex size-[32px] items-center justify-center rounded-[8px] transition-colors duration-150 hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-1 group-focus-visible:outline-[var(--accent-text)]">
              <Icon name="x" size={15} />
            </span>
          </button>
        </Tooltip>
      </div>
    </div>
  );
}
