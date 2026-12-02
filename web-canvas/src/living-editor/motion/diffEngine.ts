export interface DiffEngineOptions {
  getContainer: () => HTMLElement | null;
  reducedMotion?: () => boolean;
}

export interface RetractRequest {
  blockId: string;
  onCommitDelete: () => void;
}

interface PreparedRetractEntry {
  req: RetractRequest;
  target: HTMLElement;
  strikeLayer: HTMLElement;
}

interface PendingCollapseBatch {
  entries: PreparedRetractEntry[];
  strikeAnims: Set<Animation>;
  signal: AbortSignal;
}

interface PendingInsertRequest {
  blockId: string;
  applyInsert: () => void;
  signal: AbortSignal;
}

interface ActiveInsertFlip {
  anim: Animation;
  settle: () => void;
}

const FLIP_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';
const INSERT_DURATION_MS = 260;
const INSERT_SIBLING_CLEAR_MS = 180;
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
  private activeObservers = new Set<MutationObserver>();
  private activeOverlays = new Set<HTMLElement>();
  private animatingCounts = new Map<HTMLElement, number>();
  private activeInsertFlipByEl = new Map<HTMLElement, ActiveInsertFlip>();
  private retractingBlockIds = new Set<string>();
  private collapseQueue: PendingCollapseBatch[] = [];
  private pendingInserts: PendingInsertRequest[] = [];
  private pendingPortalIds = new Set<string>();
  private activeCollapse = false;
  private activeInsertCount = 0;
  private pendingPortalCount = 0;
  private abortController = new AbortController();

  constructor(options: DiffEngineOptions) {
    this.getContainer = options.getContainer;
    this.reducedMotion = options.reducedMotion ?? defaultReducedMotion;
  }

  hasPendingInsert(blockId: string): boolean {
    return this.pendingInserts.some((item) => item.blockId === blockId);
  }

  isRetracting(blockId: string): boolean {
    return this.retractingBlockIds.has(blockId);
  }

  hasPendingWork(): boolean {
    return (
      this.retractingBlockIds.size > 0 ||
      this.pendingInserts.length > 0 ||
      this.collapseQueue.length > 0 ||
      this.activeCollapse ||
      this.pendingPortalCount > 0
    );
  }

  replacePendingInsert(oldBlockId: string, newBlockId: string): boolean {
    const item = this.pendingInserts.find((entry) => entry.blockId === oldBlockId);
    if (!item) return false;
    item.blockId = newBlockId;
    return true;
  }

  cancelPendingInsert(blockId: string): boolean {
    const idx = this.pendingInserts.findIndex((item) => item.blockId === blockId);
    if (idx === -1) return false;
    this.pendingInserts.splice(idx, 1);
    return true;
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

    if (this.activeCollapse || this.pendingPortalCount > 0) {
      this.pendingInserts.push({
        blockId: newBlockId,
        applyInsert,
        signal: this.abortController.signal,
      });
      return;
    }

    this.runInsert(container, newBlockId, applyInsert);
  }

  private runInsert(
    container: HTMLElement,
    newBlockId: string,
    applyInsert: () => void,
  ): void {
    const signal = this.abortController.signal;
    this.activeInsertCount += 1;
    let insertDone = false;
    const finishInsert = () => {
      if (insertDone) return;
      insertDone = true;
      this.activeInsertCount = Math.max(0, this.activeInsertCount - 1);
      this.drainQueues();
    };

    // Batch READ 1: existing sibling visual positions before DOM mutation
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

    const selector = `[data-block-id="${CSS.escape(newBlockId)}"]`;
    const applyFlipAndEnter = () => {
      if (signal.aborted) return;
      const updatedBlocks = Array.from(container.querySelectorAll<HTMLElement>('[data-block-id]'));

      // Cancel any in-flight insert FLIP on siblings BEFORE measuring post-insert layout tops
      for (const el of updatedBlocks) {
        const id = el.getAttribute('data-block-id');
        if (!id || id === newBlockId) continue;
        const prevFlip = this.activeInsertFlipByEl.get(el);
        if (prevFlip) {
          this.activeAnimations.delete(prevFlip.anim);
          try {
            prevFlip.anim.cancel();
          } catch {
            // ignore
          }
          prevFlip.settle();
        }
      }

      // Batch READ 2: post-insert sibling positions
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
      const insertWaitAnims: Animation[] = [];
      const hasDownwardSiblingFlip = deltas.some((d) => d.dy < -0.5);
      const siblingFlipDuration = hasDownwardSiblingFlip
        ? INSERT_SIBLING_CLEAR_MS
        : INSERT_DURATION_MS;
      for (const { el, dy } of deltas) {
        this.markAnimating(el);
        const anim = safeAnimate(
          el,
          [{ transform: `translateY(${dy}px)` }, { transform: 'translateY(0)' }],
          { duration: siblingFlipDuration, easing: FLIP_EASING },
        );
        let settled = false;
        const settle = () => {
          if (settled) return;
          settled = true;
          if (anim && this.activeInsertFlipByEl.get(el)?.anim === anim) {
            this.activeInsertFlipByEl.delete(el);
          }
          this.unmarkAnimating(el);
        };
        if (anim) {
          this.activeInsertFlipByEl.set(el, { anim, settle });
          insertWaitAnims.push(anim);
        }
        this.trackAnim(anim, undefined, settle, settle);
      }

      if (insertedEl) {
        const targetEl = insertedEl;
        this.markAnimating(targetEl);
        const enterKeyframes: Keyframe[] = hasDownwardSiblingFlip
          ? [
              { opacity: 0, transform: 'translateY(-4px)', offset: 0 },
              { opacity: 0, transform: 'translateY(-4px)', offset: 0.72 },
              { opacity: 1, transform: 'translateY(0)', offset: 1 },
            ]
          : [
              { opacity: 0, transform: 'translateY(8px)' },
              { opacity: 1, transform: 'translateY(0)' },
            ];
        const enterAnim = safeAnimate(targetEl, enterKeyframes, {
          duration: INSERT_DURATION_MS,
          easing: hasDownwardSiblingFlip ? 'ease-out' : FLIP_EASING,
        });
        if (enterAnim) {
          insertWaitAnims.push(enterAnim);
        }
        this.trackAnim(
          enterAnim,
          undefined,
          () => {
            this.unmarkAnimating(targetEl);
          },
          () => {
            this.unmarkAnimating(targetEl);
          },
        );

        const bar = document.createElement('span');
        bar.className = 'vn-insert-bar';
        bar.setAttribute('aria-hidden', 'true');
        this.activeOverlays.add(bar);
        targetEl.appendChild(bar);
        const barKeyframes: Keyframe[] = hasDownwardSiblingFlip
          ? [
              { opacity: 0, offset: 0 },
              { opacity: 0, offset: 0.2 },
              { opacity: 1, offset: 0.28 },
              { opacity: 0, offset: 1 },
            ]
          : [{ opacity: 1 }, { opacity: 0 }];
        const barAnim = safeAnimate(bar, barKeyframes, {
          duration: INSERT_BAR_FADE_MS,
          easing: 'ease-out',
          fill: 'forwards',
        });
        const cleanBar = () => {
          this.activeOverlays.delete(bar);
          bar.remove();
        };
        this.trackAnim(barAnim, undefined, cleanBar, cleanBar);
      }

      let timerDone = false;
      let animsDone = insertWaitAnims.length === 0;
      const tryFinishInsert = () => {
        if (signal.aborted) return;
        if (timerDone && animsDone) {
          finishInsert();
        }
      };

      if (insertWaitAnims.length > 0) {
        void Promise.allSettled(
          insertWaitAnims.map((a) => a.finished ?? Promise.resolve()),
        ).then(() => {
          animsDone = true;
          tryFinishInsert();
        });
        this.schedule(INSERT_DURATION_MS + 80, () => {
          if (signal.aborted) return;
          timerDone = true;
          animsDone = true;
          finishInsert();
        });
      }

      this.schedule(INSERT_DURATION_MS, () => {
        if (signal.aborted) return;
        timerDone = true;
        tryFinishInsert();
      });
    };

    if (container.querySelector<HTMLElement>(selector)) {
      applyFlipAndEnter();
      return;
    }

    // Async ReactNodeViewRenderer portal: wait for portal commit (microtask before paint)
    this.pendingPortalCount += 1;
    this.pendingPortalIds.add(newBlockId);
    let portalHandled = false;
    let observer: MutationObserver | null = null;
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

    const onPortalReady = () => {
      if (portalHandled || signal.aborted) return;
      portalHandled = true;
      if (observer) {
        observer.disconnect();
        this.activeObservers.delete(observer);
      }
      if (fallbackTimer !== null) {
        clearTimeout(fallbackTimer);
        this.activeTimers.delete(fallbackTimer);
      }
      this.pendingPortalCount = Math.max(0, this.pendingPortalCount - 1);
      this.pendingPortalIds.delete(newBlockId);
      applyFlipAndEnter();
      this.drainQueues();
    };

    if (typeof MutationObserver === 'function') {
      observer = new MutationObserver(() => {
        if (container.querySelector<HTMLElement>(selector)) {
          onPortalReady();
        }
      });
      this.activeObservers.add(observer);
      observer.observe(container, { childList: true, subtree: true });
    }
    fallbackTimer = this.schedule(50, onPortalReady);
  }

  animateRetract(blockId: string, onCommitDelete: () => void): void {
    this.animateRetractBatch([{ blockId, onCommitDelete }]);
  }

  animateRetractBatch(requests: RetractRequest[]): void {
    if (requests.length === 0) return;

    const deduped: RetractRequest[] = [];
    const seenInBatch = new Set<string>();
    for (const req of requests) {
      if (seenInBatch.has(req.blockId) || this.retractingBlockIds.has(req.blockId)) {
        continue;
      }
      seenInBatch.add(req.blockId);
      deduped.push(req);
    }
    if (deduped.length === 0) return;

    const container = this.getContainer();
    if (!container) {
      for (const req of deduped) {
        req.onCommitDelete();
      }
      return;
    }

    const validTargets: Array<{ req: RetractRequest; target: HTMLElement }> = [];
    const missingTargets: RetractRequest[] = [];
    const portalPendingTargets: RetractRequest[] = [];
    for (const req of deduped) {
      if (this.cancelPendingInsert(req.blockId)) {
        req.onCommitDelete();
        continue;
      }
      const target = container.querySelector<HTMLElement>(
        `[data-block-id="${CSS.escape(req.blockId)}"]`,
      );
      if (target) {
        validTargets.push({ req, target });
      } else if (this.pendingPortalIds.has(req.blockId)) {
        portalPendingTargets.push(req);
      } else {
        missingTargets.push(req);
      }
    }

    for (const req of missingTargets) {
      req.onCommitDelete();
    }
    if (portalPendingTargets.length > 0) {
      const retrySignal = this.abortController.signal;
      this.schedule(16, () => {
        if (retrySignal.aborted) return;
        this.animateRetractBatch(portalPendingTargets);
      });
    }
    if (validTargets.length === 0) return;

    for (const { req } of validTargets) {
      this.retractingBlockIds.add(req.blockId);
    }

    const signal = this.abortController.signal;

    if (this.reducedMotion()) {
      const opAnimations = new Set<Animation>();
      for (const { target } of validTargets) {
        this.markAnimating(target);
        this.trackAnim(
          safeAnimate(target, [{ opacity: 1 }, { opacity: 0 }], {
            duration: REDUCED_FADE_MS,
            easing: 'ease-out',
            fill: 'forwards',
          }),
          opAnimations,
        );
      }
      this.schedule(REDUCED_FADE_MS, () => {
        if (signal.aborted) return;
        this.cancelOpAnimations(opAnimations);
        for (const { req, target } of validTargets) {
          this.unmarkAnimating(target);
          this.retractingBlockIds.delete(req.blockId);
          req.onCommitDelete();
        }
      });
      return;
    }

    // Batch READ before ANY DOM writes
    const measured = validTargets.map(({ req, target }) => {
      const targetRect = target.getBoundingClientRect();
      const contentEl = target.querySelector<HTMLElement>('.vn-block-content') ?? target;
      const lineSegments = collectLineSegments(contentEl, targetRect);
      return { req, target, lineSegments };
    });

    // Batch WRITE: create strikethrough overlays & Phase 1 (350ms) scaleX sweep
    const strikeAnims = new Set<Animation>();
    const prepared: PreparedRetractEntry[] = [];

    for (const item of measured) {
      this.markAnimating(item.target);
      const strikeLayer = document.createElement('div');
      strikeLayer.className = 'vn-strike-layer';
      strikeLayer.setAttribute('aria-hidden', 'true');
      this.activeOverlays.add(strikeLayer);

      const bars: HTMLElement[] = item.lineSegments.map((seg) => {
        const bar = document.createElement('span');
        bar.className = 'vn-strike-bar';
        bar.style.top = `${seg.top}px`;
        bar.style.left = `${seg.left}px`;
        bar.style.width = `${seg.width}px`;
        bar.style.transform = 'scaleX(0)';
        strikeLayer.appendChild(bar);
        return bar;
      });
      item.target.appendChild(strikeLayer);
      prepared.push({ req: item.req, target: item.target, strikeLayer });

      const perBarDuration = Math.max(
        120,
        Math.round(RETRACT_STRIKE_MS / Math.max(1, bars.length)),
      );
      const staggerStep =
        bars.length > 1
          ? Math.round((RETRACT_STRIKE_MS - perBarDuration) / (bars.length - 1))
          : 0;

      bars.forEach((bar, idx) => {
        this.trackAnim(
          safeAnimate(bar, [{ transform: 'scaleX(0)' }, { transform: 'scaleX(1)' }], {
            duration: perBarDuration,
            delay: idx * staggerStep,
            easing: 'ease-out',
            fill: 'forwards',
          }),
          strikeAnims,
        );
      });
    }

    // Phase 2 (+350ms -> 400ms calm cognitive hold at opacity 0.55)
    this.schedule(RETRACT_STRIKE_MS, () => {
      if (signal.aborted) return;
      for (const entry of prepared) {
        if (!entry.target.isConnected) continue;
        this.trackAnim(
          safeAnimate(entry.target, [{ opacity: 1 }, { opacity: 0.55 }], {
            duration: 140,
            easing: 'ease-out',
            fill: 'forwards',
          }),
          strikeAnims,
        );
      }
    });

    // Phase 3 (+750ms -> serialize collapse + sibling FLIP slide up so transforms never overlap)
    this.schedule(RETRACT_STRIKE_MS + RETRACT_HOLD_MS, () => {
      if (signal.aborted) return;
      this.collapseQueue.push({ entries: prepared, strikeAnims, signal });
      this.processNextCollapse();
    });
  }

  private drainQueues(): void {
    if (this.activeCollapse || this.pendingPortalCount > 0) return;

    while (
      this.pendingInserts.length > 0 &&
      !this.activeCollapse &&
      this.pendingPortalCount === 0
    ) {
      const next = this.pendingInserts.shift()!;
      if (next.signal.aborted) return;
      const container = this.getContainer();
      if (!container) {
        next.applyInsert();
        continue;
      }
      this.runInsert(container, next.blockId, next.applyInsert);
    }

    if (!this.activeCollapse && this.pendingPortalCount === 0 && this.activeInsertCount === 0) {
      this.processNextCollapse();
    }
  }

  private processNextCollapse(): void {
    if (this.activeCollapse || this.activeInsertCount > 0 || this.pendingPortalCount > 0) return;

    while (this.collapseQueue.length > 0) {
      const batch = this.collapseQueue.shift()!;
      if (batch.signal.aborted) return;

      const container = this.getContainer();
      const connected: PreparedRetractEntry[] = [];
      const disconnected: PreparedRetractEntry[] = [];
      for (const entry of batch.entries) {
        if (container && entry.target.isConnected) {
          connected.push(entry);
        } else {
          disconnected.push(entry);
        }
      }

      for (const entry of disconnected) {
        this.activeOverlays.delete(entry.strikeLayer);
        entry.strikeLayer.remove();
        this.unmarkAnimating(entry.target);
        this.retractingBlockIds.delete(entry.req.blockId);
        entry.req.onCommitDelete();
      }

      if (connected.length === 0 || !container) {
        this.cancelOpAnimations(batch.strikeAnims);
        continue;
      }

      this.activeCollapse = true;

      // Batch READ fresh post-prior-commit DOM geometry
      const allBlocks = Array.from(container.querySelectorAll<HTMLElement>('[data-block-id]'));
      const indexByEl = new Map<HTMLElement, number>();
      allBlocks.forEach((el, idx) => indexByEl.set(el, idx));

      connected.sort(
        (a, b) => (indexByEl.get(a.target) ?? 0) - (indexByEl.get(b.target) ?? 0),
      );

      const shiftByTarget = new Map<HTMLElement, number>();
      for (const entry of connected) {
        const rect = entry.target.getBoundingClientRect();
        shiftByTarget.set(entry.target, Math.max(24, rect.height));
      }

      let runningShift = 0;
      const retractedShiftMap = new Map<HTMLElement, number>();
      const siblingShifts: Array<{ el: HTMLElement; shift: number }> = [];
      for (const el of allBlocks) {
        const ownShift = shiftByTarget.get(el);
        if (ownShift !== undefined) {
          if (runningShift > 0) {
            retractedShiftMap.set(el, runningShift);
          }
          runningShift += ownShift;
        } else if (runningShift > 0) {
          siblingShifts.push({ el, shift: runningShift });
        }
      }

      // Batch WRITE Phase 3 (250ms collapse + cumulative sibling FLIP slide up)
      const collapseAnims = new Set<Animation>();
      for (const entry of connected) {
        const ownOffset = retractedShiftMap.get(entry.target) ?? 0;
        const keyframes: Keyframe[] =
          ownOffset > 0
            ? [
                { opacity: 0.55, transform: 'translateY(0)' },
                { opacity: 0, transform: `translateY(-${ownOffset}px)` },
              ]
            : [{ opacity: 0.55 }, { opacity: 0 }];
        this.trackAnim(
          safeAnimate(entry.target, keyframes, {
            duration: RETRACT_COLLAPSE_MS,
            easing: FLIP_EASING,
            fill: 'forwards',
          }),
          collapseAnims,
        );
      }

      for (const { el, shift } of siblingShifts) {
        this.markAnimating(el);
        this.trackAnim(
          safeAnimate(
            el,
            [{ transform: 'translateY(0)' }, { transform: `translateY(-${shift}px)` }],
            { duration: RETRACT_COLLAPSE_MS, easing: FLIP_EASING, fill: 'forwards' },
          ),
          collapseAnims,
        );
      }

      // Finalize (+250ms): cancel only this batch's animations and commit ProseMirror deletions
      this.schedule(RETRACT_COLLAPSE_MS, () => {
        if (batch.signal.aborted) return;
        this.cancelOpAnimations(batch.strikeAnims);
        this.cancelOpAnimations(collapseAnims);
        for (const entry of connected) {
          this.activeOverlays.delete(entry.strikeLayer);
          entry.strikeLayer.remove();
          this.unmarkAnimating(entry.target);
          this.retractingBlockIds.delete(entry.req.blockId);
        }
        for (const { el } of siblingShifts) {
          this.unmarkAnimating(el);
        }
        this.activeCollapse = false;
        for (const entry of connected) {
          entry.req.onCommitDelete();
        }
        this.drainQueues();
      });

      return;
    }
  }

  dispose(): void {
    this.abortController.abort();
    this.abortController = new AbortController();
    this.collapseQueue.length = 0;
    this.pendingInserts.length = 0;
    this.retractingBlockIds.clear();
    this.pendingPortalIds.clear();
    this.activeCollapse = false;
    this.activeInsertCount = 0;
    this.pendingPortalCount = 0;
    this.activeInsertFlipByEl.clear();
    for (const observer of this.activeObservers) {
      observer.disconnect();
    }
    this.activeObservers.clear();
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

  private schedule(delayMs: number, fn: () => void): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      this.activeTimers.delete(timer);
      fn();
    }, delayMs);
    this.activeTimers.add(timer);
    return timer;
  }

  private trackAnim(
    anim: Animation | null,
    opSet?: Set<Animation>,
    onDone?: () => void,
    onReject?: () => void,
  ): void {
    if (!anim) {
      onDone?.();
      return;
    }
    this.activeAnimations.add(anim);
    if (opSet) {
      opSet.add(anim);
      void anim.finished?.catch(() => {});
      return;
    }
    void anim.finished
      ?.then(() => {
        this.activeAnimations.delete(anim);
        onDone?.();
      })
      .catch(() => {
        this.activeAnimations.delete(anim);
        onReject?.();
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
