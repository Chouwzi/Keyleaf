export interface ScrollAnchorOptions {
  scrollElement: HTMLElement;
  contentElement?: HTMLElement | null;
  liveMode?: boolean;
  onPinnedChange: (pinned: boolean) => void;
  onSaveAnchor?: (blockId: string | null) => void;
}

export class ScrollAnchorController {
  private readonly scrollEl: HTMLElement;
  private readonly contentEl: HTMLElement | null;
  private readonly onPinnedChange: (pinned: boolean) => void;
  private readonly onSaveAnchor?: (blockId: string | null) => void;
  private liveMode: boolean;
  private pinned = true;
  private followingBottom = false;
  private programmaticScrollTarget: number | null = null;
  private programmaticRafId: number | null = null;
  private programmaticTimerId: ReturnType<typeof setTimeout> | null = null;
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
    this.scrollEl.addEventListener('scroll', this.handleScroll, { passive: true });
    this.setupObserver();
    this.setupResizeObserver();
  }

  isPinned(): boolean {
    return this.pinned;
  }

  setLiveMode(live: boolean): void {
    this.liveMode = live;
  }

  resetPinned(pinned = true): void {
    this.pinned = pinned;
    if (!pinned) {
      this.followingBottom = false;
    }
    this.onPinnedChange(pinned);
  }

  resetToTop(): void {
    this.followingBottom = false;
    this.setProgrammaticScrollTarget(0);
    this.scrollEl.scrollTop = 0;
  }

  scrollToBottom(behavior: ScrollBehavior = 'smooth'): void {
    this.pinned = true;
    this.followingBottom = true;
    this.onPinnedChange(true);
    const maxScrollTop = Math.max(0, this.scrollEl.scrollHeight - this.scrollEl.clientHeight);
    this.setProgrammaticScrollTarget(maxScrollTop);
    this.scrollEl.scrollTo({
      top: this.scrollEl.scrollHeight,
      behavior,
    });
  }

  scrollToBlock(blockId: string, behavior: ScrollBehavior = 'smooth'): void {
    const target = this.scrollEl.querySelector<HTMLElement>(
      `[data-block-id="${CSS.escape(blockId)}"]`,
    );
    if (!target) return;
    target.scrollIntoView({ behavior, block: 'center' });
  }

  notifyContentMutated(isLiveMode: boolean): void {
    this.liveMode = isLiveMode;
    this.refreshObservedBlocks();
    if (isLiveMode && this.pinned) {
      this.scrollToBottom('auto');
    }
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
    this.clearProgrammaticScrollTimers();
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
    if (!this.liveMode) {
      return;
    }
    if (this.programmaticScrollTarget !== null) {
      if (Math.abs(this.scrollEl.scrollTop - this.programmaticScrollTarget) <= 2) {
        return;
      }
      this.clearProgrammaticScrollTimers();
      this.programmaticScrollTarget = null;
    }
    const distFromBottom =
      this.scrollEl.scrollHeight - this.scrollEl.scrollTop - this.scrollEl.clientHeight;
    const nextPinned = distFromBottom <= 32;
    if (!nextPinned) {
      this.followingBottom = false;
    }
    if (nextPinned !== this.pinned) {
      this.pinned = nextPinned;
      this.onPinnedChange(nextPinned);
    }
  };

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

  private setupResizeObserver(): void {
    if (typeof ResizeObserver === 'undefined' || !this.contentEl) return;
    this.resizeObserver = new ResizeObserver(() => {
      if (!this.pinned || !this.liveMode || !this.followingBottom) return;
      this.scrollToBottom('auto');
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
