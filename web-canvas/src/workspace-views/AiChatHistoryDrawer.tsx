import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { foldVietnameseText, type AiChatThread } from '../bridge-client';
import { useI18n } from '../i18n';
import {
  CustomAlertDialog,
  CustomButton,
  Icon,
  Tooltip,
  trapTabKey,
  useFocusRestore,
} from '../ui-primitives';

export interface AiChatHistoryDrawerProps {
  open: boolean;
  isCompact: boolean;
  threads: readonly AiChatThread[];
  activeThreadId: string | null;
  onClose: () => void;
  onNewChat: () => void;
  onSelectThread: (threadId: string) => void;
  onTogglePin: (threadId: string, pinned: boolean) => void;
  onRenameThread: (threadId: string, nextTitle: string) => void;
  onDeleteThread: (threadId: string) => void;
}

const DISMISS_SWIPE_THRESHOLD_PX = 76;

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function AiChatHistoryDrawer({
  open,
  isCompact,
  threads,
  activeThreadId,
  onClose,
  onNewChat,
  onSelectThread,
  onTogglePin,
  onRenameThread,
  onDeleteThread,
}: AiChatHistoryDrawerProps) {
  const { t } = useI18n();
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const dragStateRef = useRef<{ pointerId: number; startY: number; offsetY: number } | null>(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [pendingDeleteThread, setPendingDeleteThread] = useState<AiChatThread | null>(null);

  useEffect(() => {
    if (renamingId) {
      renameInputRef.current?.focus();
    }
  }, [renamingId]);

  useFocusRestore(open && isCompact);

  useEffect(() => {
    if (!open || !isCompact) return;

    const isTopmostModal = () => {
      if (!panelRef.current) return false;
      const modals = document.querySelectorAll(
        '[role="alertdialog"], [role="dialog"][aria-modal="true"]',
      );
      return modals.length === 0 || modals[modals.length - 1] === panelRef.current;
    };

    const handleCaptureKeyDown = (event: KeyboardEvent) => {
      if (!isTopmostModal()) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };

    const handleBubbleKeyDown = (event: KeyboardEvent) => {
      if (!isTopmostModal()) return;
      if (event.key === 'Tab' && panelRef.current) {
        trapTabKey(event, panelRef.current);
        event.stopPropagation();
        event.stopImmediatePropagation();
      }
    };

    window.addEventListener('keydown', handleCaptureKeyDown, true);
    window.addEventListener('keydown', handleBubbleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleCaptureKeyDown, true);
      window.removeEventListener('keydown', handleBubbleKeyDown);
    };
  }, [open, isCompact, onClose]);

  const filteredThreads = useMemo(() => {
    const folded = foldVietnameseText(searchQuery).replace(/\s+/g, ' ').trim();
    if (!folded) return threads;
    return threads.filter((thread) => {
      if (foldVietnameseText(thread.title).includes(folded)) return true;
      for (const turn of thread.turns) {
        if (foldVietnameseText(turn.contentMd).includes(folded)) return true;
      }
      return false;
    });
  }, [threads, searchQuery]);

  const pinnedThreads = useMemo(
    () => filteredThreads.filter((thread) => thread.pinned),
    [filteredThreads],
  );
  const recentThreads = useMemo(
    () => filteredThreads.filter((thread) => !thread.pinned),
    [filteredThreads],
  );

  const commitRename = (event?: FormEvent) => {
    event?.preventDefault();
    if (!renamingId) return;
    const trimmed = renameDraft.trim();
    if (trimmed) {
      onRenameThread(renamingId, trimmed);
    }
    setRenamingId(null);
    setRenameDraft('');
  };

  const handleHeaderPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!isCompact) return;
    if ((event.target as Element | null)?.closest('button')) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    dragStateRef.current = { pointerId: event.pointerId, startY: event.clientY, offsetY: 0 };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Ignore synthetic capture failures
    }
  };

  const handleHeaderPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    const panel = panelRef.current;
    if (!drag || !panel || event.pointerId !== drag.pointerId) return;
    const dy = Math.max(0, event.clientY - drag.startY);
    drag.offsetY = dy;
    panel.style.transition = 'none';
    panel.style.transform = `translate3d(0, ${dy.toFixed(1)}px, 0)`;
  };

  const finishHeaderDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    const panel = panelRef.current;
    if (!drag || event.pointerId !== drag.pointerId) return;
    dragStateRef.current = null;
    if (drag.offsetY >= DISMISS_SWIPE_THRESHOLD_PX) {
      if (panel) {
        panel.style.transform = '';
        panel.style.transition = '';
      }
      onClose();
      return;
    }
    if (panel) {
      panel.style.transition = prefersReducedMotion()
        ? 'none'
        : 'transform 260ms var(--ease-apple-spring)';
      panel.style.transform = 'translate3d(0, 0, 0)';
    }
  };

  const renderThreadRow = (thread: AiChatThread) => {
    const isActive = thread.id === activeThreadId;
    const isRenaming = renamingId === thread.id;

    if (isRenaming) {
      return (
        <form
          key={thread.id}
          onSubmit={commitRename}
          className="flex items-center gap-1 rounded-[9px] px-2 py-1"
          style={{
            backgroundColor: 'var(--bg-elevated)',
            border: '1px solid var(--accent)',
          }}
        >
          <input
            ref={renameInputRef}
            type="text"
            data-testid={`ai-chat-rename-input-${thread.id}`}
            aria-label={t('aiChat.renameThread')}
            value={renameDraft}
            onChange={(event) => setRenameDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                setRenamingId(null);
                setRenameDraft('');
              }
            }}
            className="kl-input-bare h-[36px] min-h-[36px] min-w-0 flex-1 bg-transparent text-[16px] outline-none min-[960px]:text-[13px]"
            style={{ color: 'var(--text-primary)' }}
          />
          <button
            type="submit"
            aria-label={t('common.save')}
            className="kl-hit-target-btn group inline-flex size-[44px] min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center border-0 bg-transparent p-0"
            style={{ touchAction: 'manipulation' }}
          >
            <span
              className="inline-flex size-[28px] items-center justify-center rounded-[7px] hover:bg-[var(--bg-hover)] group-focus-visible:outline-2 group-focus-visible:outline-[var(--accent-text)]"
              style={{ color: 'var(--accent-text)' }}
            >
              <Icon name="check" size={14} />
            </span>
          </button>
        </form>
      );
    }

    return (
      <div
        key={thread.id}
        data-testid={`ai-chat-thread-row-${thread.id}`}
        className="group relative flex items-center rounded-[9px] transition-colors duration-150 hover:bg-[var(--bg-hover)]"
        style={{
          backgroundColor: isActive ? 'var(--accent-soft)' : 'transparent',
        }}
      >
        <button
          type="button"
          onClick={() => {
            onSelectThread(thread.id);
            if (isCompact) onClose();
          }}
          className="kl-focus-ring flex min-h-[44px] min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-[9px] border-0 bg-transparent px-2.5 py-2 text-left text-[13px] font-medium"
          style={{
            color: isActive ? 'var(--accent-text)' : 'var(--text-primary)',
            touchAction: 'manipulation',
          }}
        >
          <span className="min-w-0 flex-1 truncate">{thread.title}</span>
        </button>

        <div className="flex shrink-0 items-center pr-0.5 opacity-100 transition-opacity duration-150 min-[960px]:opacity-0 min-[960px]:group-hover:opacity-100 min-[960px]:group-focus-within:opacity-100">
          <Tooltip
            content={thread.pinned ? t('aiChat.unpinThread') : t('aiChat.pinThread')}
            placement="top"
          >
            <button
              type="button"
              data-testid={`ai-chat-pin-${thread.id}`}
              aria-label={thread.pinned ? t('aiChat.unpinThread') : t('aiChat.pinThread')}
              aria-pressed={thread.pinned}
              onClick={() => onTogglePin(thread.id, !thread.pinned)}
              className="kl-hit-target-btn group/btn -mx-1.5 inline-flex size-[44px] min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center border-0 bg-transparent p-0"
              style={{ touchAction: 'manipulation' }}
            >
              <span
                className="inline-flex size-[28px] items-center justify-center rounded-[7px] transition-colors duration-150 hover:bg-[var(--bg-subtle)] group-focus-visible/btn:outline-2 group-focus-visible/btn:outline-[var(--accent-text)]"
                style={{
                  color: thread.pinned ? 'var(--accent-text)' : 'var(--text-secondary)',
                }}
              >
                <Icon name="pin" size={13} filled={thread.pinned} />
              </span>
            </button>
          </Tooltip>

          <Tooltip content={t('aiChat.renameThread')} placement="top">
            <button
              type="button"
              data-testid={`ai-chat-rename-${thread.id}`}
              aria-label={t('aiChat.renameThread')}
              onClick={() => {
                setRenamingId(thread.id);
                setRenameDraft(thread.title);
              }}
              className="kl-hit-target-btn group/btn -mx-1.5 inline-flex size-[44px] min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center border-0 bg-transparent p-0"
              style={{ touchAction: 'manipulation' }}
            >
              <span
                className="inline-flex size-[28px] items-center justify-center rounded-[7px] transition-colors duration-150 hover:bg-[var(--bg-subtle)] group-focus-visible/btn:outline-2 group-focus-visible/btn:outline-[var(--accent-text)]"
                style={{ color: 'var(--text-secondary)' }}
              >
                <Icon name="pencil" size={13} />
              </span>
            </button>
          </Tooltip>

          <Tooltip content={t('aiChat.deleteThread')} placement="top">
            <button
              type="button"
              data-testid={`ai-chat-delete-${thread.id}`}
              aria-label={t('aiChat.deleteThread')}
              onClick={() => setPendingDeleteThread(thread)}
              className="kl-hit-target-btn group/btn -mx-1.5 inline-flex size-[44px] min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center border-0 bg-transparent p-0"
              style={{ touchAction: 'manipulation' }}
            >
              <span
                className="inline-flex size-[28px] items-center justify-center rounded-[7px] transition-colors duration-150 hover:bg-[var(--bg-subtle)] group-focus-visible/btn:outline-2 group-focus-visible/btn:outline-[var(--accent-text)]"
                style={{ color: 'var(--danger-text)' }}
              >
                <Icon name="trash" size={13} />
              </span>
            </button>
          </Tooltip>
        </div>
      </div>
    );
  };

  const drawerBody = (
    <>
      <div
        className={
          isCompact
            ? 'flex shrink-0 touch-none flex-col items-center pt-2'
            : 'flex shrink-0 flex-col'
        }
        style={{ borderBottom: '1px solid var(--border-hairline)' }}
        onPointerDown={handleHeaderPointerDown}
        onPointerMove={handleHeaderPointerMove}
        onPointerUp={finishHeaderDrag}
        onPointerCancel={finishHeaderDrag}
      >
        {isCompact ? (
          <span
            aria-hidden="true"
            className="mb-1 h-1 w-9 rounded-full"
            style={{ backgroundColor: 'var(--border-strong)' }}
          />
        ) : null}

        <div className="flex w-full items-center justify-between gap-2 px-3 py-2">
          <h2
            id={titleId}
            className="m-0 min-w-0 flex-1 truncate whitespace-nowrap pl-1 text-[13.5px] font-semibold"
            style={{ color: 'var(--text-primary)' }}
          >
            {t('aiChat.chats')}
          </h2>

          <div className="flex shrink-0 items-center gap-0.5">
            {isCompact ? (
              <CustomButton
                variant="ghost"
                size="sm"
                data-testid="ai-chat-drawer-new"
                onClick={() => {
                  onNewChat();
                  onClose();
                }}
              >
                <Icon name="plus" size={14} />
                <span>{t('aiChat.newChat')}</span>
              </CustomButton>
            ) : (
              <Tooltip content={t('aiChat.newChat')} placement="bottom">
                <CustomButton
                  variant="icon"
                  visualSize="sm"
                  aria-label={t('aiChat.newChat')}
                  data-testid="ai-chat-drawer-new"
                  onClick={onNewChat}
                >
                  <Icon name="plus" size={15} />
                </CustomButton>
              </Tooltip>
            )}
            <CustomButton
              variant="icon"
              visualSize="sm"
              aria-label={t('common.close')}
              onClick={onClose}
            >
              <Icon name="x" size={15} />
            </CustomButton>
          </div>
        </div>
      </div>

      {/* Diacritic-Insensitive History Search */}
      <div className="shrink-0 px-3 pt-2.5 pb-2">
        <div
          className="kl-focus-ring flex h-[38px] items-center gap-1.5 rounded-[9px] border border-transparent pl-2.5 pr-1"
          style={{ backgroundColor: 'var(--bg-subtle)' }}
        >
          <Icon
            name="search"
            size={13}
            className="shrink-0"
            style={{ color: 'var(--text-secondary)' }}
          />
          <input
            type="text"
            data-testid="ai-chat-history-search"
            aria-label={t('aiChat.searchChats')}
            placeholder={t('aiChat.searchChats')}
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            className="kl-input-bare h-[44px] min-h-[44px] w-full min-w-0 flex-1 bg-transparent text-[16px] outline-none placeholder:text-[var(--text-muted)] min-[960px]:text-[13px]"
            style={{ color: 'var(--text-primary)' }}
          />
          {searchQuery.trim().length > 0 ? (
            <CustomButton
              variant="icon"
              visualSize="xs"
              aria-label={t('home.clearFilter')}
              onClick={() => setSearchQuery('')}
            >
              <Icon name="x" size={12} />
            </CustomButton>
          ) : null}
        </div>
      </div>

      {/* Thread Lists */}
      <div
        data-testid="ai-chat-history-list"
        className="kl-scroll-subtle flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain px-2.5 pt-1 pb-4"
      >
        {threads.length === 0 ? (
          <p className="m-0 px-2 py-6 text-center text-[13px]" style={{ color: 'var(--text-muted)' }}>
            {t('aiChat.emptyHistory')}
          </p>
        ) : filteredThreads.length === 0 ? (
          <p className="m-0 px-2 py-6 text-center text-[13px]" style={{ color: 'var(--text-muted)' }}>
            {t('aiChat.noMatchingChats')}
          </p>
        ) : (
          <>
            {pinnedThreads.length > 0 ? (
              <section className="flex shrink-0 flex-col gap-0.5">
                <span
                  data-testid="ai-chat-pinned-heading"
                  className="px-2.5 pb-1 text-[11.5px] font-semibold"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {t('aiChat.pinnedSection')}
                </span>
                {pinnedThreads.map(renderThreadRow)}
              </section>
            ) : null}

            {recentThreads.length > 0 ? (
              <section className="flex shrink-0 flex-col gap-0.5">
                <span
                  data-testid="ai-chat-recent-heading"
                  className="px-2.5 pb-1 text-[11.5px] font-semibold"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {t('aiChat.recentSection')}
                </span>
                {recentThreads.map(renderThreadRow)}
              </section>
            ) : null}
          </>
        )}
      </div>

      {/* Guardrail C5: CustomAlertDialog confirmation for Delete chat */}
      <CustomAlertDialog
        open={pendingDeleteThread !== null}
        title={t('aiChat.deleteThreadTitle')}
        description={t('aiChat.deleteThreadDesc', {
          title: pendingDeleteThread?.title ?? '',
        })}
        cancelLabel={t('common.cancel')}
        confirmLabel={t('aiChat.deleteThread')}
        confirmVariant="danger"
        onCancel={() => setPendingDeleteThread(null)}
        onConfirm={() => {
          if (pendingDeleteThread) {
            onDeleteThread(pendingDeleteThread.id);
          }
          setPendingDeleteThread(null);
        }}
      />
    </>
  );

  if (!open) return null;

  if (!isCompact) {
    return (
      <aside
        aria-label={t('aiChat.chats')}
        aria-labelledby={titleId}
        data-testid="ai-chat-history-drawer"
        data-drawer-layout="desktop"
        className="kl-chat-history-enter flex h-full min-h-0 w-[264px] shrink-0 flex-col overflow-hidden"
        style={{
          backgroundColor: 'var(--bg-sidebar)',
          borderRight: '1px solid var(--border-hairline)',
          color: 'var(--text-primary)',
        }}
      >
        {drawerBody}
      </aside>
    );
  }

  if (typeof document === 'undefined') return null;

  return createPortal(
    <div
      role="presentation"
      className="fixed inset-0 flex items-end justify-center"
      style={{
        zIndex: 'var(--z-modal)',
        backgroundColor: 'var(--scrim)',
        WebkitBackdropFilter: 'blur(4px)',
        backdropFilter: 'blur(4px)',
      }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-testid="ai-chat-history-drawer"
        data-drawer-layout="mobile"
        className="kl-modal-enter flex w-full max-w-[560px] flex-col overflow-hidden rounded-t-[20px] pb-[max(12px,env(safe-area-inset-bottom))] outline-none"
        style={{
          minHeight: 'min(360px, 60dvh)',
          maxHeight: 'calc(var(--vn-viewport-height, 100dvh) - 24px)',
          backgroundColor: 'var(--bg-elevated)',
          color: 'var(--text-primary)',
          border: '1px solid var(--border-hairline)',
          borderBottom: 0,
          boxShadow: 'var(--shadow-settings)',
        }}
      >
        {drawerBody}
      </div>
    </div>,
    document.body,
  );
}
