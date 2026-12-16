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
import {
  clearEditorFindState,
  findTextRanges,
  normalizeFindText,
  setEditorFindState,
  type FindQueryOptions,
  type LivingEditorInstance,
} from '../living-editor';
import { useI18n } from '../i18n';
import { Icon, Tooltip } from '../ui-primitives';

export { normalizeFindText };

export type SessionFindBarProps = Readonly<{
  open: boolean;
  isCompact: boolean;
  lectureId: string | null;
  blocks: readonly NoteBlock[];
  editor?: LivingEditorInstance | null;
  containerRef: RefObject<HTMLElement | null>;
  focusNonce: number;
  onClose: () => void;
}>;

export function matchBlocksByQuery(
  blocks: readonly NoteBlock[],
  query: string,
  domTextByBlockId?: ReadonlyMap<string, string>,
  options?: Partial<Omit<FindQueryOptions, 'query'>>,
): string[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const opts: FindQueryOptions = {
    query: trimmed,
    caseSensitive: options?.caseSensitive ?? false,
    wholeWord: options?.wholeWord ?? false,
    useRegex: options?.useRegex ?? false,
  };
  const matched: string[] = [];
  for (const block of blocks) {
    if (block.status === 'retracted' || block.type === 'divider') continue;
    const domText = domTextByBlockId?.get(block.id) ?? '';
    const candidate = domText.length > 0 ? domText : block.contentMd;
    const res = findTextRanges(candidate, opts);
    if (res.invalidRegex) return [];
    if (res.ranges.length > 0) {
      matched.push(block.id);
    }
  }
  return matched;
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
  editor,
  containerRef,
  focusNonce,
  onClose,
}: SessionFindBarProps) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [useRegex, setUseRegex] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [editorMatchSummary, setEditorMatchSummary] = useState<{
    total: number;
    invalidRegex: boolean;
  }>({ total: 0, invalidRegex: false });

  const inputRef = useRef<HTMLInputElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);

  const findOptions = useMemo<FindQueryOptions>(
    () => ({
      query,
      caseSensitive,
      wholeWord,
      useRegex,
    }),
    [query, caseSensitive, wholeWord, useRegex],
  );

  // Capture trigger focus on closed -> open transition; clear query & decorations on close.
  useLayoutEffect(() => {
    if (open && !wasOpenRef.current) {
      previousFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    if (!open && wasOpenRef.current) {
      setQuery('');
      setActiveIndex(0);
      setEditorMatchSummary({ total: 0, invalidRegex: false });
      clearEditorFindState(editor);
    }
    wasOpenRef.current = open;
  }, [open, editor]);

  // Reset find query whenever the active lecture switches.
  useEffect(() => {
    setQuery('');
    setActiveIndex(0);
    setEditorMatchSummary({ total: 0, invalidRegex: false });
    clearEditorFindState(editor);
  }, [lectureId, editor]);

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

  // Fallback match counting when mounted without a TipTap editor instance (e.g. isolated unit tests).
  const fallbackSummary = useMemo(() => {
    if (!open || !query || editor) {
      return { total: 0, invalidRegex: false };
    }
    let total = 0;
    for (const block of blocks) {
      if (block.status === 'retracted' || block.type === 'divider') continue;
      const res = findTextRanges(block.contentMd, findOptions);
      if (res.invalidRegex) {
        return { total: 0, invalidRegex: true };
      }
      total += res.ranges.length;
    }
    return { total, invalidRegex: false };
  }, [open, query, editor, blocks, findOptions]);

  // Synchronize read-only ProseMirror inline decorations whenever query, options, blocks, or activeIndex changes.
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    if (!open || query.length === 0) {
      clearEditorFindState(editor);
      setEditorMatchSummary({ total: 0, invalidRegex: false });
      return;
    }

    const state = setEditorFindState(editor, findOptions, activeIndex);
    if (!state) return;
    setEditorMatchSummary({
      total: state.matches.length,
      invalidRegex: state.invalidRegex,
    });
    if (state.matches.length > 0 && state.activeIndex !== activeIndex) {
      setActiveIndex(state.activeIndex);
    }

    // Scroll active inline span (or atom block fallback) cleanly into center view.
    const root = containerRef.current;
    if (root && state.matches.length > 0) {
      const activeEl = root.querySelector<HTMLElement>(
        '.vn-find-hit-active, .vn-find-atom-hit-active',
      );
      if (activeEl && typeof activeEl.scrollIntoView === 'function') {
        activeEl.scrollIntoView({
          behavior: prefersReducedMotion() ? 'auto' : 'smooth',
          block: 'center',
        });
      }
    }
  }, [open, query, findOptions, activeIndex, blocks, editor, containerRef]);

  // Clear ProseMirror decorations cleanly on unmount.
  useEffect(() => {
    return () => {
      clearEditorFindState(editor);
    };
  }, [editor]);

  const totalMatches = editor ? editorMatchSummary.total : fallbackSummary.total;
  const invalidRegex = editor ? editorMatchSummary.invalidRegex : fallbackSummary.invalidRegex;
  const safeActiveIndex = totalMatches > 0 ? Math.min(activeIndex, totalMatches - 1) : 0;

  const handleClose = useCallback(() => {
    clearEditorFindState(editor);
    onClose();
    const prev = previousFocusRef.current;
    previousFocusRef.current = null;
    if (prev && prev.isConnected) {
      prev.focus();
    }
  }, [editor, onClose]);

  const handleStep = useCallback(
    (delta: 1 | -1) => {
      if (totalMatches === 0) return;
      setActiveIndex((prev) => (prev + delta + totalMatches) % totalMatches);
    },
    [totalMatches],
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

  const hasQuery = query.length > 0;
  const hasMatches = totalMatches > 0 && !invalidRegex;
  let statusLabel = '';
  if (invalidRegex && hasQuery) {
    statusLabel = t('sessionFind.invalidRegex');
  } else if (hasMatches) {
    statusLabel = `${safeActiveIndex + 1} / ${totalMatches}`;
  } else if (hasQuery) {
    statusLabel = '0 / 0';
  }

  const toggleOption = (
    setter: (updater: (prev: boolean) => boolean) => void,
  ) => {
    setter((prev) => !prev);
    setActiveIndex(0);
    inputRef.current?.focus();
  };

  const optionButtonClass =
    'group -my-1.5 -mx-1.5 inline-flex size-[44px] min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0 focus-visible:outline-none';

  const optionPillClass = (active: boolean) =>
    `inline-flex h-[26px] min-w-[26px] items-center justify-center rounded-[6px] px-1 font-mono text-[11.5px] font-semibold leading-none transition-colors duration-150 group-focus-visible:outline-2 group-focus-visible:outline-offset-1 group-focus-visible:outline-[var(--accent-text)] ${
      active
        ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] ring-1 ring-inset ring-[var(--accent-surface-border)]'
        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
    }`;

  let searchIconColor = 'var(--text-muted)';
  if (invalidRegex) {
    searchIconColor = 'var(--danger-text)';
  } else if (hasQuery) {
    searchIconColor = 'var(--accent-text)';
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
          ? 'absolute inset-x-3 top-[58px] flex flex-wrap items-center gap-1 rounded-[14px] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] p-1.5 shadow-[var(--shadow-popover)]'
          : 'absolute right-4 top-[58px] flex w-[min(488px,calc(100%-32px))] items-center gap-1 rounded-[14px] border border-[var(--border-hairline)] bg-[var(--bg-elevated)] p-1.5 shadow-[var(--shadow-popover)]'
      }
      style={{ zIndex: 'var(--z-popover)' }}
    >
      <div className="kl-focus-ring flex min-w-0 flex-1 items-center gap-1 rounded-[8px] border border-transparent pl-2 pr-0.5">
        <Icon
          name="search"
          size={15}
          aria-hidden="true"
          className="shrink-0"
          style={{ color: searchIconColor }}
        />
        <input
          ref={inputRef}
          type="text"
          data-testid="session-find-input"
          aria-label={t('sessionFind.placeholder')}
          aria-invalid={invalidRegex || undefined}
          placeholder={t('sessionFind.placeholder')}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActiveIndex(0);
          }}
          onKeyDown={handleInputKeyDown}
          className="kl-input-bare -my-1.5 h-[44px] min-h-[44px] min-w-[72px] flex-1 bg-transparent py-[11px] text-[16px] leading-[22px] outline-none placeholder:text-[var(--text-muted)] min-[960px]:text-[13.5px]"
          style={{ color: 'var(--text-primary)' }}
        />

        {hasQuery ? (
          <button
            type="button"
            data-testid="session-find-clear"
            aria-label={t('sessionFind.clear')}
            onClick={() => {
              setQuery('');
              setActiveIndex(0);
              inputRef.current?.focus();
            }}
            className="group -my-1.5 -mx-1.5 inline-flex size-[44px] min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0 focus-visible:outline-none"
            style={{ color: 'var(--text-secondary)' }}
          >
            <span className="inline-flex size-[26px] items-center justify-center rounded-full transition-colors duration-150 hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-1 group-focus-visible:outline-[var(--accent-text)]">
              <Icon name="x" size={12} />
            </span>
          </button>
        ) : null}

        <div className="flex shrink-0 items-center gap-0.5 pl-0.5" role="group" aria-label={t('sessionFind.label')}>
          <Tooltip content={t('sessionFind.matchCase')} placement="bottom">
            <button
              type="button"
              data-testid="session-find-opt-case"
              aria-label={t('sessionFind.matchCase')}
              aria-pressed={caseSensitive}
              onClick={() => toggleOption(setCaseSensitive)}
              className={optionButtonClass}
              style={{ touchAction: 'manipulation' }}
            >
              <span className={optionPillClass(caseSensitive)}>Aa</span>
            </button>
          </Tooltip>

          <Tooltip content={t('sessionFind.wholeWord')} placement="bottom">
            <button
              type="button"
              data-testid="session-find-opt-word"
              aria-label={t('sessionFind.wholeWord')}
              aria-pressed={wholeWord}
              onClick={() => toggleOption(setWholeWord)}
              className={optionButtonClass}
              style={{ touchAction: 'manipulation' }}
            >
              <span className={optionPillClass(wholeWord)}>
                <span className="underline decoration-current underline-offset-2">ab</span>
              </span>
            </button>
          </Tooltip>

          <Tooltip content={t('sessionFind.useRegex')} placement="bottom">
            <button
              type="button"
              data-testid="session-find-opt-regex"
              aria-label={t('sessionFind.useRegex')}
              aria-pressed={useRegex}
              onClick={() => toggleOption(setUseRegex)}
              className={optionButtonClass}
              style={{ touchAction: 'manipulation' }}
            >
              <span className={optionPillClass(useRegex)}>.*</span>
            </button>
          </Tooltip>
        </div>
      </div>

      {statusLabel ? (
        <span
          data-testid="session-find-count"
          aria-live="polite"
          className="shrink-0 px-1 font-mono text-[11.5px] font-medium tabular-nums"
          style={{
            color: hasMatches ? 'var(--text-secondary)' : 'var(--danger-text)',
          }}
        >
          {statusLabel}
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
            style={{ color: 'var(--text-secondary)', touchAction: 'manipulation' }}
          >
            <span className="inline-flex size-[30px] items-center justify-center rounded-[8px] transition-colors duration-150 hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-1 group-focus-visible:outline-[var(--accent-text)]">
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
            style={{ color: 'var(--text-secondary)', touchAction: 'manipulation' }}
          >
            <span className="inline-flex size-[30px] items-center justify-center rounded-[8px] transition-colors duration-150 hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-1 group-focus-visible:outline-[var(--accent-text)]">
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
            style={{ color: 'var(--text-secondary)', touchAction: 'manipulation' }}
          >
            <span className="inline-flex size-[30px] items-center justify-center rounded-[8px] transition-colors duration-150 hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-offset-1 group-focus-visible:outline-[var(--accent-text)]">
              <Icon name="x" size={14} />
            </span>
          </button>
        </Tooltip>
      </div>
    </div>
  );
}
