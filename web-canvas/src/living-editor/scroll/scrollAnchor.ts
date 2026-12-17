export interface ScrollAnchorOptions {
  scrollElement: HTMLElement;
  contentElement?: HTMLElement | null;
  liveMode?: boolean;
  onPinnedChange: (pinned: boolean) => void;
  onSaveAnchor?: (blockId: string | null) => void;
}

export interface ViewportAnchorSnapshot {
  readonly anchorBlockId: string;
  readonly prevTop: number;
}

const SCROLLEND_FALLBACK_IDLE_MS = 180;

export class ScrollAnchorController {
  private readonly scrollEl: HTMLElement;
  private readonly contentEl: HTMLElement | null;
  private readonly onPinnedChange: (pinned: boolean) => void;
  private readonly onSaveAnchor?: (blockId: string | null) => void;
  private readonly supportsScrollEnd: boolean;
  private liveMode: boolean;
  private pinned = true;
  private followingBottom = false;
  private smoothScrollingToBottom = false;
  private lastSmoothScrollTop = 0;
  private lastSmoothRetargetAt = 0;
  private smoothScrollTimerId: ReturnType<typeof setTimeout> | null = null;
  private scrollEndFallbackTimerId: ReturnType<typeof setTimeout> | null = null;
  private postPortalAnchorRafId: number | null = null;
  private programmaticScrollTarget: number | null = null;
  private programmaticRafId: number | null = null;
  private programmaticTimerId: ReturnType<typeof setTimeout> | null = null;
  private restoreRaf1: number | null = null;
  private restoreRaf2: number | null = null;
  private anchorTimer: ReturnType<typeof setTimeout> | null = null;
  private observer: IntersectionObserver | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private visibleIds = new Set<string>();

  constructor(options: ScrollAnchorOptions) {
    this.scrollEl = options.scrollElement;
    this.contentEl = options.contentElement ?? null;
    this.liveMode = options.liveMode ?? true;
    this.onPinnedChange = options.onPinnedChange;
    this.onSaveAnchor = options.onSaveAnchor;
    this.supportsScrollEnd = typeof window !== 'undefined' && 'onscrollend' in window;
    this.scrollEl.addEventListener('scroll', this.handleScroll, { passive: true });
    this.scrollEl.addEventListener('scrollend', this.handleScrollEnd, { passive: true });
    this.scrollEl.addEventListener('wheel', this.handleWheel, { passive: true });
    this.scrollEl.addEventListener('touchstart', this.handleTouchStart, { passive: true });
    this.setupObserver();
    this.setupResizeObserver();
  }

  isPinned(): boolean {
    return this.pinned;
  }

  setLiveMode(live: boolean): void {
    this.liveMode = live;
    if (!live) {
      this.clearSmoothScroll();
    }
  }

  resetPinned(pinned = true): void {
    this.clearSmoothScroll();
    this.pinned = pinned;
    if (!pinned) {
      this.followingBottom = false;
    }
    this.onPinnedChange(pinned);
  }

  resetToTop(): void {
    this.clearSmoothScroll();
    this.clearRestoreTimers();
    this.followingBottom = false;
    this.setProgrammaticScrollTarget(0);
    this.scrollEl.scrollTop = 0;
  }

  scrollToBottom(behavior: ScrollBehavior = 'smooth'): void {
    this.clearRestoreTimers();
    this.pinned = true;
    this.followingBottom = true;
    this.onPinnedChange(true);

    if (behavior === 'smooth') {
      this.clearProgrammaticScrollTimers();
      this.programmaticScrollTarget = null;
      this.startSmoothScrollToBottom();
      this.scrollEl.scrollTo({
        top: this.scrollEl.scrollHeight,
        behavior: 'smooth',
      });
      const distFromBottom =
        this.scrollEl.scrollHeight - this.scrollEl.scrollTop - this.scrollEl.clientHeight;
      if (distFromBottom <= 2) {
        this.clearSmoothScroll();
      }
      return;
    }

    this.clearSmoothScroll();
    const maxScrollTop = Math.max(0, this.scrollEl.scrollHeight - this.scrollEl.clientHeight);
    this.setProgrammaticScrollTarget(maxScrollTop);
    this.scrollEl.scrollTo({
      top: this.scrollEl.scrollHeight,
      behavior,
    });
  }

  scrollToBlock(blockId: string, behavior: ScrollBehavior = 'smooth'): boolean {
    const target = this.scrollEl.querySelector<HTMLElement>(
      `[data-block-id="${CSS.escape(blockId)}"]`,
    );
    if (!target) return false;
    this.clearSmoothScroll();
    this.clearProgrammaticScrollTimers();
    if (this.postPortalAnchorRafId !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(this.postPortalAnchorRafId);
      this.postPortalAnchorRafId = null;
    }
    this.followingBottom = false;
    target.scrollIntoView({ behavior, block: 'center' });
    const distFromBottom =
      this.scrollEl.scrollHeight - this.scrollEl.scrollTop - this.scrollEl.clientHeight;
    const nextPinned = distFromBottom <= 32;
    if (nextPinned !== this.pinned) {
      this.pinned = nextPinned;
      this.onPinnedChange(nextPinned);
    }
    return true;
  }

  restoreAnchor(blockId: string, onDone?: () => void): void {
    this.clearSmoothScroll();
    this.clearProgrammaticScrollTimers();
    if (this.postPortalAnchorRafId !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(this.postPortalAnchorRafId);
      this.postPortalAnchorRafId = null;
    }
    this.clearRestoreTimers();
    this.followingBottom = false;

    const applyRestore = () => {
      const target = this.scrollEl.querySelector<HTMLElement>(
        `[data-block-id="${CSS.escape(blockId)}"]`,
      );
      if (target) {
        target.scrollIntoView({ behavior: 'auto', block: 'center' });
        const distFromBottom =
          this.scrollEl.scrollHeight - this.scrollEl.scrollTop - this.scrollEl.clientHeight;
        const nextPinned = distFromBottom <= 32;
        this.pinned = nextPinned;
        this.followingBottom = nextPinned;
        this.onPinnedChange(nextPinned);
      }
      onDone?.();
    };

    if (typeof requestAnimationFrame === 'function') {
      this.restoreRaf1 = requestAnimationFrame(() => {
        this.restoreRaf1 = null;
        this.restoreRaf2 = requestAnimationFrame(() => {
          this.restoreRaf2 = null;
          applyRestore();
        });
      });
    } else {
      applyRestore();
    }
  }

  cancelRestoreAnchor(): void {
    this.clearRestoreTimers();
  }

  notifyContentMutated(isLiveMode: boolean): void {
    this.liveMode = isLiveMode;
    this.refreshObservedBlocks();
    if (isLiveMode && this.pinned && this.restoreRaf1 === null && this.restoreRaf2 === null) {
      this.scrollToBottom(this.smoothScrollingToBottom ? 'smooth' : 'auto');
    }
  }

  /**
   * Captures the top-most visible block element below any mutating slot so unpinned
   * readers stay pixel-locked when blocks above the viewport expand (replaces missing
   * CSS `overflow-anchor` in Safari/WebKit).
   */
  captureViewportAnchor(excludeBlockIds?: ReadonlySet<string>): ViewportAnchorSnapshot | null {
    if (this.pinned) return null;
    const containerRect = this.scrollEl.getBoundingClientRect();
    const blocks = this.scrollEl.querySelectorAll<HTMLElement>('[data-block-id]');
    for (const el of blocks) {
      const id = el.getAttribute('data-block-id');
      if (!id || excludeBlockIds?.has(id)) continue;
      if (el.getAttribute('data-outage-folded') === 'true') continue;
      const rect = el.getBoundingClientRect();
      if (rect.height <= 0 && rect.width <= 0) continue;
      if (rect.bottom > containerRect.top + 4 && rect.top < containerRect.bottom) {
        return { anchorBlockId: id, prevTop: rect.top };
      }
    }
    return null;
  }

  restoreViewportAnchor(snapshot: ViewportAnchorSnapshot | null): boolean {
    if (!snapshot || this.pinned) return false;
    const anchorEl = this.scrollEl.querySelector<HTMLElement>(
      `[data-block-id="${CSS.escape(snapshot.anchorBlockId)}"]`,
    );
    if (!anchorEl) return false;
    const nextTop = anchorEl.getBoundingClientRect().top;
    const deltaY = nextTop - snapshot.prevTop;
    if (Math.abs(deltaY) < 0.5) return false;
    const nextScrollTop = Math.max(0, this.scrollEl.scrollTop + deltaY);
    this.setProgrammaticScrollTarget(nextScrollTop);
    this.scrollEl.scrollTop = nextScrollTop;
    return true;
  }

  /**
   * Runs one deferred animation-frame anchor check after a synchronous restore so
   * asynchronously mounted TipTap ReactNodeView portals (e.g. code/math/table/audio cards)
   * above the viewport cannot shift an unpinned reader once their portals commit.
   * Aborts immediately if the user manually scrolls before the frame fires.
   */
  schedulePostPortalAnchorRestore(snapshot: ViewportAnchorSnapshot | null): void {
    if (!snapshot || this.pinned || typeof window === 'undefined') return;
    if (this.postPortalAnchorRafId !== null) {
      window.cancelAnimationFrame(this.postPortalAnchorRafId);
      this.postPortalAnchorRafId = null;
    }
    const expectedScrollTop = this.scrollEl.scrollTop;
    this.postPortalAnchorRafId = window.requestAnimationFrame(() => {
      this.postPortalAnchorRafId = null;
      if (this.pinned) return;
      if (Math.abs(this.scrollEl.scrollTop - expectedScrollTop) > 1.5) return;
      this.restoreViewportAnchor(snapshot);
    });
  }

  runPreservingViewportAnchor<T>(
    mutate: () => T,
    excludeBlockIds?: ReadonlySet<string>,
  ): T {
    const snapshot = this.captureViewportAnchor(excludeBlockIds);
    const result = mutate();
    if (snapshot) {
      this.restoreViewportAnchor(snapshot);
    }
    return result;
  }

  isBlockAboveViewport(blockId: string, fallbackLeadBlockId?: string): boolean {
    const resolveVisibleElement = (id: string): HTMLElement | null => {
      const el = this.scrollEl.querySelector<HTMLElement>(
        `[data-block-id="${CSS.escape(id)}"]`,
      );
      if (!el) return null;
      if (el.getAttribute('data-outage-folded') === 'true') return null;
      const rect = el.getBoundingClientRect();
      if (rect.height <= 0 && rect.width <= 0) return null;
      return el;
    };

    const targetEl =
      resolveVisibleElement(blockId) ??
      (fallbackLeadBlockId ? resolveVisibleElement(fallbackLeadBlockId) : null);
    if (!targetEl) return false;
    const containerRect = this.scrollEl.getBoundingClientRect();
    const rect = targetEl.getBoundingClientRect();
    return rect.bottom <= containerRect.top + 8;
  }

  refreshObservedBlocks(): void {
    if (!this.observer) return;
    this.observer.disconnect();
    this.visibleIds.clear();
    const blocks = this.scrollEl.querySelectorAll<HTMLElement>('[data-block-id]');
    for (const block of blocks) {
      this.observer.observe(block);
    }
  }

  dispose(): void {
    this.scrollEl.removeEventListener('scroll', this.handleScroll);
    this.scrollEl.removeEventListener('scrollend', this.handleScrollEnd);
    this.scrollEl.removeEventListener('wheel', this.handleWheel);
    this.scrollEl.removeEventListener('touchstart', this.handleTouchStart);
    this.clearSmoothScroll();
    this.clearProgrammaticScrollTimers();
    if (this.postPortalAnchorRafId !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(this.postPortalAnchorRafId);
      this.postPortalAnchorRafId = null;
    }
    this.clearRestoreTimers();
    this.programmaticScrollTarget = null;
    if (this.anchorTimer) {
      clearTimeout(this.anchorTimer);
      this.anchorTimer = null;
    }
    this.observer?.disconnect();
    this.observer = null;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.visibleIds.clear();
  }

  private readonly handleScroll = (): void => {
    if (this.anchorTimer !== null) {
      this.scheduleAnchorSave();
    }
    if (!this.liveMode) {
      return;
    }
    if (this.smoothScrollingToBottom) {
      const currentTop = this.scrollEl.scrollTop;
      const distFromBottom =
        this.scrollEl.scrollHeight - currentTop - this.scrollEl.clientHeight;
      if (distFromBottom <= 32) {
        this.clearSmoothScroll();
        this.followingBottom = true;
        if (!this.pinned) {
          this.pinned = true;
          this.onPinnedChange(true);
        }
        return;
      }
      if (currentTop < this.lastSmoothScrollTop - 2) {
        this.clearSmoothScroll();
        this.followingBottom = false;
        if (this.pinned) {
          this.pinned = false;
          this.onPinnedChange(false);
        }
        return;
      }
      this.lastSmoothScrollTop = Math.max(this.lastSmoothScrollTop, currentTop);
      this.scheduleScrollEndFallback();
      return;
    }
    if (this.programmaticScrollTarget !== null) {
      if (
        Math.abs(this.scrollEl.scrollTop - this.programmaticScrollTarget) <= 2 ||
        (this.followingBottom && this.scrollEl.scrollTop >= this.programmaticScrollTarget - 2)
      ) {
        return;
      }
      this.clearProgrammaticScrollTimers();
      this.programmaticScrollTarget = null;
    }
    const distFromBottom =
      this.scrollEl.scrollHeight - this.scrollEl.scrollTop - this.scrollEl.clientHeight;
    const nextPinned = distFromBottom <= 32;
    this.followingBottom = nextPinned;
    if (nextPinned !== this.pinned) {
      this.pinned = nextPinned;
      this.onPinnedChange(nextPinned);
    }
  };

  private readonly handleWheel = (event: WheelEvent): void => {
    if (!this.liveMode || !this.smoothScrollingToBottom || event.deltaY >= 0) {
      return;
    }
    const distFromBottom =
      this.scrollEl.scrollHeight - this.scrollEl.scrollTop - this.scrollEl.clientHeight;
    if (distFromBottom > 32) {
      this.clearSmoothScroll();
      this.followingBottom = false;
      if (this.pinned) {
        this.pinned = false;
        this.onPinnedChange(false);
      }
    }
  };

  private readonly handleTouchStart = (): void => {
    if (!this.liveMode || !this.smoothScrollingToBottom) {
      return;
    }
    const distFromBottom =
      this.scrollEl.scrollHeight - this.scrollEl.scrollTop - this.scrollEl.clientHeight;
    if (distFromBottom > 32) {
      this.clearSmoothScroll();
      this.followingBottom = false;
      if (this.pinned) {
        this.pinned = false;
        this.onPinnedChange(false);
      }
    }
  };

  private readonly handleScrollEnd = (): void => {
    if (!this.liveMode || !this.smoothScrollingToBottom) {
      return;
    }
    const distFromBottom =
      this.scrollEl.scrollHeight - this.scrollEl.scrollTop - this.scrollEl.clientHeight;
    if (distFromBottom <= 32) {
      this.clearSmoothScroll();
      this.followingBottom = true;
      if (!this.pinned) {
        this.pinned = true;
        this.onPinnedChange(true);
      }
      return;
    }
    if (Date.now() - this.lastSmoothRetargetAt > 80) {
      this.clearSmoothScroll();
      this.followingBottom = false;
      if (this.pinned) {
        this.pinned = false;
        this.onPinnedChange(false);
      }
    }
  };

  private startSmoothScrollToBottom(): void {
    this.clearSmoothScrollTimer();
    this.smoothScrollingToBottom = true;
    this.lastSmoothScrollTop = this.scrollEl.scrollTop;
    this.lastSmoothRetargetAt = Date.now();
    this.smoothScrollTimerId = setTimeout(() => {
      this.smoothScrollTimerId = null;
      if (!this.smoothScrollingToBottom) return;
      this.clearSmoothScroll();
      if (!this.liveMode) return;
      const distFromBottom =
        this.scrollEl.scrollHeight - this.scrollEl.scrollTop - this.scrollEl.clientHeight;
      const nextPinned = distFromBottom <= 32;
      this.followingBottom = nextPinned;
      if (nextPinned !== this.pinned) {
        this.pinned = nextPinned;
        this.onPinnedChange(nextPinned);
      }
    }, 1500);
    this.scheduleScrollEndFallback();
  }

  private scheduleScrollEndFallback(): void {
    if (this.supportsScrollEnd || !this.smoothScrollingToBottom) return;
    this.clearScrollEndFallbackTimer();
    this.scrollEndFallbackTimerId = setTimeout(() => {
      this.scrollEndFallbackTimerId = null;
      this.handleScrollEnd();
    }, SCROLLEND_FALLBACK_IDLE_MS);
  }

  private clearScrollEndFallbackTimer(): void {
    if (this.scrollEndFallbackTimerId !== null) {
      clearTimeout(this.scrollEndFallbackTimerId);
      this.scrollEndFallbackTimerId = null;
    }
  }

  private clearSmoothScroll(): void {
    this.smoothScrollingToBottom = false;
    this.clearSmoothScrollTimer();
    this.clearScrollEndFallbackTimer();
  }

  private clearSmoothScrollTimer(): void {
    if (this.smoothScrollTimerId !== null) {
      clearTimeout(this.smoothScrollTimerId);
      this.smoothScrollTimerId = null;
    }
  }

  private setProgrammaticScrollTarget(target: number): void {
    this.clearProgrammaticScrollTimers();
    this.programmaticScrollTarget = target;
    const scheduleClear = () => {
      this.programmaticTimerId = setTimeout(() => {
        this.programmaticTimerId = null;
        this.programmaticScrollTarget = null;
      }, 50);
    };
    if (typeof requestAnimationFrame === 'function') {
      this.programmaticRafId = requestAnimationFrame(() => {
        this.programmaticRafId = null;
        scheduleClear();
      });
    } else {
      scheduleClear();
    }
  }

  private clearProgrammaticScrollTimers(): void {
    if (this.programmaticRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.programmaticRafId);
      this.programmaticRafId = null;
    }
    if (this.programmaticTimerId !== null) {
      clearTimeout(this.programmaticTimerId);
      this.programmaticTimerId = null;
    }
  }

  private clearRestoreTimers(): void {
    if (this.restoreRaf1 !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.restoreRaf1);
      this.restoreRaf1 = null;
    }
    if (this.restoreRaf2 !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.restoreRaf2);
      this.restoreRaf2 = null;
    }
  }

  private setupResizeObserver(): void {
    if (typeof ResizeObserver === 'undefined' || !this.contentEl) return;
    this.resizeObserver = new ResizeObserver(() => {
      if (!this.pinned || !this.liveMode || !this.followingBottom) return;
      this.scrollToBottom(this.smoothScrollingToBottom ? 'smooth' : 'auto');
    });
    this.resizeObserver.observe(this.contentEl);
  }

  private setupObserver(): void {
    if (typeof IntersectionObserver === 'undefined') return;
    this.observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const id = entry.target.getAttribute('data-block-id');
          if (!id) continue;
          if (entry.isIntersecting) {
            this.visibleIds.add(id);
          } else {
            this.visibleIds.delete(id);
          }
        }
        this.scheduleAnchorSave();
      },
      { root: this.scrollEl, threshold: 0.1 },
    );
    this.refreshObservedBlocks();
  }

  private scheduleAnchorSave(): void {
    if (!this.onSaveAnchor) return;
    if (this.anchorTimer) {
      clearTimeout(this.anchorTimer);
    }
    this.anchorTimer = setTimeout(() => {
      this.anchorTimer = null;
      const ordered = Array.from(this.scrollEl.querySelectorAll<HTMLElement>('[data-block-id]'));
      const topmost = ordered.find((el) => {
        const id = el.getAttribute('data-block-id');
        return Boolean(id && this.visibleIds.has(id));
      });
      this.onSaveAnchor?.(topmost?.getAttribute('data-block-id') ?? null);
    }, 300);
  }
}
