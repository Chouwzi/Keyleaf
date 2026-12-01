export interface ScrollAnchorOptions {
  scrollElement: HTMLElement;
  onPinnedChange: (pinned: boolean) => void;
  onSaveAnchor?: (blockId: string | null) => void;
}

export class ScrollAnchorController {
  private readonly scrollEl: HTMLElement;
  private readonly onPinnedChange: (pinned: boolean) => void;
  private readonly onSaveAnchor?: (blockId: string | null) => void;
  private pinned = true;
  private anchorTimer: ReturnType<typeof setTimeout> | null = null;
  private observer: IntersectionObserver | null = null;
  private visibleIds = new Set<string>();

  constructor(options: ScrollAnchorOptions) {
    this.scrollEl = options.scrollElement;
    this.onPinnedChange = options.onPinnedChange;
    this.onSaveAnchor = options.onSaveAnchor;
    this.scrollEl.addEventListener('scroll', this.handleScroll, { passive: true });
    this.setupObserver();
  }

  isPinned(): boolean {
    return this.pinned;
  }

  resetPinned(pinned = true): void {
    this.pinned = pinned;
    this.onPinnedChange(pinned);
  }

  scrollToBottom(behavior: ScrollBehavior = 'smooth'): void {
    this.pinned = true;
    this.onPinnedChange(true);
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
    this.refreshObservedBlocks();
    if (isLiveMode && this.pinned) {
      this.scrollEl.scrollTo({
        top: this.scrollEl.scrollHeight,
        behavior: 'auto',
      });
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
    if (this.anchorTimer) {
      clearTimeout(this.anchorTimer);
      this.anchorTimer = null;
    }
    this.observer?.disconnect();
    this.observer = null;
    this.visibleIds.clear();
  }

  private readonly handleScroll = (): void => {
    const distFromBottom =
      this.scrollEl.scrollHeight - this.scrollEl.scrollTop - this.scrollEl.clientHeight;
    const nextPinned = distFromBottom <= 32;
    if (nextPinned !== this.pinned) {
      this.pinned = nextPinned;
      this.onPinnedChange(nextPinned);
    }
  };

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
