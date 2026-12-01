export interface DiffEngineOptions {
  getContainer: () => HTMLElement | null;
  reducedMotion?: () => boolean;
}

const FLIP_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';
const INSERT_DURATION_MS = 260;
const INSERT_BAR_FADE_MS = 900;
const RETRACT_STRIKE_MS = 350;
const RETRACT_HOLD_MS = 400;
const RETRACT_COLLAPSE_MS = 250;
const REDUCED_FADE_MS = 90;

interface LineSegment {
  top: number;
  left: number;
  width: number;
}

function defaultReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function safeAnimate(
  el: Element,
  keyframes: Keyframe[],
  options: KeyframeAnimationOptions,
): Animation | null {
  if (typeof el.animate !== 'function') return null;
  try {
    return el.animate(keyframes, options);
  } catch {
    return null;
  }
}

function collectLineSegments(contentEl: HTMLElement, hostRect: DOMRect): LineSegment[] {
  const segments: LineSegment[] = [];
  const doc = contentEl.ownerDocument;
  if (!doc || typeof doc.createRange !== 'function') return segments;

  const walker = doc.createTreeWalker(contentEl, NodeFilter.SHOW_TEXT);
  const range = doc.createRange();
  let node = walker.nextNode();
  while (node) {
    if (node.textContent && node.textContent.trim().length > 0) {
      range.selectNodeContents(node);
      const rects = Array.from(range.getClientRects?.() ?? []);
      for (const rect of rects) {
        if (rect.width > 1 && rect.height > 1) {
          segments.push({
            top: rect.top - hostRect.top + rect.height * 0.55,
            left: rect.left - hostRect.left,
            width: rect.width,
          });
        }
      }
    }
    node = walker.nextNode();
  }

  if (segments.length === 0 && hostRect.width > 8) {
    segments.push({
      top: hostRect.height * 0.5,
      left: 8,
      width: Math.max(24, hostRect.width - 16),
    });
  }
  return segments;
}

export class DiffEngine {
  private readonly getContainer: () => HTMLElement | null;
  private readonly reducedMotion: () => boolean;
  private activeAnimations = new Set<Animation>();
  private activeTimers = new Set<ReturnType<typeof setTimeout>>();
  private activeOverlays = new Set<HTMLElement>();
  private animatingCounts = new Map<HTMLElement, number>();
  private abortController = new AbortController();

  constructor(options: DiffEngineOptions) {
    this.getContainer = options.getContainer;
    this.reducedMotion = options.reducedMotion ?? defaultReducedMotion;
  }

  animateInsert(newBlockId: string, applyInsert: () => void): void {
    const container = this.getContainer();
    if (!container) {
      applyInsert();
      return;
    }

    if (this.reducedMotion()) {
      applyInsert();
      const inserted = container.querySelector<HTMLElement>(
        `[data-block-id="${CSS.escape(newBlockId)}"]`,
      );
      if (inserted) {
        this.trackAnim(
          safeAnimate(inserted, [{ opacity: 0 }, { opacity: 1 }], {
            duration: REDUCED_FADE_MS,
            easing: 'ease-out',
          }),
        );
      }
      return;
    }

    // Batch READ 1: existing sibling positions before DOM mutation
    const firstTops = new Map<string, number>();
    const existingBlocks = container.querySelectorAll<HTMLElement>('[data-block-id]');
    for (const el of existingBlocks) {
      const id = el.getAttribute('data-block-id');
      if (id) {
        firstTops.set(id, el.getBoundingClientRect().top);
      }
    }

    // MUTATE DOM once
    applyInsert();

    // Batch READ 2: post-insert sibling positions
    const updatedBlocks = Array.from(container.querySelectorAll<HTMLElement>('[data-block-id]'));
    const deltas: Array<{ el: HTMLElement; dy: number }> = [];
    let insertedEl: HTMLElement | null = null;

    for (const el of updatedBlocks) {
      const id = el.getAttribute('data-block-id');
      if (!id) continue;
      if (id === newBlockId) {
        insertedEl = el;
        continue;
      }
      const firstTop = firstTops.get(id);
      if (firstTop !== undefined) {
        const lastTop = el.getBoundingClientRect().top;
        const dy = firstTop - lastTop;
        if (Math.abs(dy) >= 0.5) {
          deltas.push({ el, dy });
        }
      }
    }

    // Batch WRITE: compositor-only transforms & opacity
    for (const { el, dy } of deltas) {
      this.markAnimating(el);
      const anim = safeAnimate(
        el,
        [{ transform: `translateY(${dy}px)` }, { transform: 'translateY(0)' }],
        { duration: INSERT_DURATION_MS, easing: FLIP_EASING },
      );
      this.trackAnim(anim, undefined, () => {
        this.unmarkAnimating(el);
      });
    }

    if (insertedEl) {
      const targetEl = insertedEl;
      this.markAnimating(targetEl);
      const enterAnim = safeAnimate(
        targetEl,
        [
          { opacity: 0, transform: 'translateY(8px)' },
          { opacity: 1, transform: 'translateY(0)' },
        ],
        { duration: INSERT_DURATION_MS, easing: FLIP_EASING },
      );
      this.trackAnim(enterAnim, undefined, () => {
        this.unmarkAnimating(targetEl);
      });

      const bar = document.createElement('span');
      bar.className = 'vn-insert-bar';
      bar.setAttribute('aria-hidden', 'true');
      this.activeOverlays.add(bar);
      targetEl.appendChild(bar);
      const barAnim = safeAnimate(bar, [{ opacity: 1 }, { opacity: 0 }], {
        duration: INSERT_BAR_FADE_MS,
        easing: 'ease-out',
        fill: 'forwards',
      });
      this.trackAnim(barAnim, undefined, () => {
        this.activeOverlays.delete(bar);
        bar.remove();
      });
    }
  }

  animateRetract(blockId: string, onCommitDelete: () => void): void {
    const container = this.getContainer();
    const target = container?.querySelector<HTMLElement>(
      `[data-block-id="${CSS.escape(blockId)}"]`,
    );

    if (!container || !target) {
      onCommitDelete();
      return;
    }

    const signal = this.abortController.signal;
    const opAnimations = new Set<Animation>();

    if (this.reducedMotion()) {
      this.markAnimating(target);
      this.trackAnim(
        safeAnimate(target, [{ opacity: 1 }, { opacity: 0 }], {
          duration: REDUCED_FADE_MS,
          easing: 'ease-out',
          fill: 'forwards',
        }),
        opAnimations,
      );
      this.schedule(REDUCED_FADE_MS, () => {
        if (signal.aborted) return;
        this.cancelOpAnimations(opAnimations);
        this.unmarkAnimating(target);
        onCommitDelete();
      });
      return;
    }

    // Batch READ before ANY DOM writes
    const targetRect = target.getBoundingClientRect();
    const contentEl = target.querySelector<HTMLElement>('.vn-block-content') ?? target;
    const lineSegments = collectLineSegments(contentEl, targetRect);
    const allBlocks = Array.from(container.querySelectorAll<HTMLElement>('[data-block-id]'));
    const targetIdx = allBlocks.indexOf(target);
    const followingSiblings = targetIdx >= 0 ? allBlocks.slice(targetIdx + 1) : [];
    const shiftHeight = Math.max(24, targetRect.height);

    // Batch WRITE: create strikethrough overlay
    this.markAnimating(target);
    const strikeLayer = document.createElement('div');
    strikeLayer.className = 'vn-strike-layer';
    strikeLayer.setAttribute('aria-hidden', 'true');
    this.activeOverlays.add(strikeLayer);

    const bars: HTMLElement[] = lineSegments.map((seg) => {
      const bar = document.createElement('span');
      bar.className = 'vn-strike-bar';
      bar.style.top = `${seg.top}px`;
      bar.style.left = `${seg.left}px`;
      bar.style.width = `${seg.width}px`;
      bar.style.transform = 'scaleX(0)';
      strikeLayer.appendChild(bar);
      return bar;
    });
    target.appendChild(strikeLayer);

    // Phase 1 (350ms): sequential line sweep via scaleX
    const perBarDuration = Math.max(120, Math.round(RETRACT_STRIKE_MS / Math.max(1, bars.length)));
    const staggerStep = bars.length > 1 ? Math.round((RETRACT_STRIKE_MS - perBarDuration) / (bars.length - 1)) : 0;

    bars.forEach((bar, idx) => {
      this.trackAnim(
        safeAnimate(bar, [{ transform: 'scaleX(0)' }, { transform: 'scaleX(1)' }], {
          duration: perBarDuration,
          delay: idx * staggerStep,
          easing: 'ease-out',
          fill: 'forwards',
        }),
        opAnimations,
      );
    });

    // Phase 2 (+350ms -> 400ms calm cognitive hold at opacity 0.55)
    this.schedule(RETRACT_STRIKE_MS, () => {
      if (signal.aborted) return;
      this.trackAnim(
        safeAnimate(target, [{ opacity: 1 }, { opacity: 0.55 }], {
          duration: 140,
          easing: 'ease-out',
          fill: 'forwards',
        }),
        opAnimations,
      );
    });

    // Phase 3 (+750ms -> 250ms collapse + sibling FLIP slide up)
    this.schedule(RETRACT_STRIKE_MS + RETRACT_HOLD_MS, () => {
      if (signal.aborted) return;
      this.trackAnim(
        safeAnimate(target, [{ opacity: 0.55 }, { opacity: 0 }], {
          duration: RETRACT_COLLAPSE_MS,
          easing: FLIP_EASING,
          fill: 'forwards',
        }),
        opAnimations,
      );
      for (const sibling of followingSiblings) {
        this.markAnimating(sibling);
        this.trackAnim(
          safeAnimate(
            sibling,
            [{ transform: 'translateY(0)' }, { transform: `translateY(-${shiftHeight}px)` }],
            { duration: RETRACT_COLLAPSE_MS, easing: FLIP_EASING, fill: 'forwards' },
          ),
          opAnimations,
        );
      }
    });

    // Finalize (+1000ms): cancel ONLY this operation's temporary animations and commit single ProseMirror delete tx
    this.schedule(RETRACT_STRIKE_MS + RETRACT_HOLD_MS + RETRACT_COLLAPSE_MS, () => {
      if (signal.aborted) return;
      this.cancelOpAnimations(opAnimations);
      this.activeOverlays.delete(strikeLayer);
      strikeLayer.remove();
      this.unmarkAnimating(target);
      for (const sibling of followingSiblings) {
        this.unmarkAnimating(sibling);
      }
      onCommitDelete();
    });
  }

  dispose(): void {
    this.abortController.abort();
    this.abortController = new AbortController();
    for (const timer of this.activeTimers) {
      clearTimeout(timer);
    }
    this.activeTimers.clear();
    this.cancelAllAnimations();
    for (const overlay of this.activeOverlays) {
      overlay.remove();
    }
    this.activeOverlays.clear();
    for (const el of this.animatingCounts.keys()) {
      el.removeAttribute('data-animating');
    }
    this.animatingCounts.clear();
    const container = this.getContainer();
    if (container) {
      for (const node of container.querySelectorAll('.vn-strike-layer, .vn-strike-bar, .vn-insert-bar')) {
        node.remove();
      }
      for (const node of container.querySelectorAll('[data-animating]')) {
        node.removeAttribute('data-animating');
      }
    }
  }

  private markAnimating(el: HTMLElement): void {
    const count = this.animatingCounts.get(el) ?? 0;
    this.animatingCounts.set(el, count + 1);
    el.setAttribute('data-animating', 'true');
  }

  private unmarkAnimating(el: HTMLElement): void {
    const count = (this.animatingCounts.get(el) ?? 0) - 1;
    if (count <= 0) {
      this.animatingCounts.delete(el);
      el.removeAttribute('data-animating');
    } else {
      this.animatingCounts.set(el, count);
    }
  }

  private schedule(delayMs: number, fn: () => void): void {
    const timer = setTimeout(() => {
      this.activeTimers.delete(timer);
      fn();
    }, delayMs);
    this.activeTimers.add(timer);
  }

  private trackAnim(
    anim: Animation | null,
    opSet?: Set<Animation>,
    onDone?: () => void,
  ): void {
    if (!anim) {
      onDone?.();
      return;
    }
    this.activeAnimations.add(anim);
    opSet?.add(anim);
    void anim.finished
      ?.then(() => {
        this.activeAnimations.delete(anim);
        opSet?.delete(anim);
        onDone?.();
      })
      .catch(() => {
        this.activeAnimations.delete(anim);
        opSet?.delete(anim);
      });
  }

  private cancelOpAnimations(opSet: Set<Animation>): void {
    for (const anim of opSet) {
      this.activeAnimations.delete(anim);
      try {
        anim.cancel();
      } catch {
        // ignore
      }
    }
    opSet.clear();
  }

  private cancelAllAnimations(): void {
    for (const anim of this.activeAnimations) {
      try {
        anim.cancel();
      } catch {
        // ignore
      }
    }
    this.activeAnimations.clear();
  }
}
