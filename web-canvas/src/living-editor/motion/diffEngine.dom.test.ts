// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DiffEngine } from './diffEngine';

interface MockAnimRecord {
  el: Element;
  keyframes: Keyframe[];
  options: KeyframeAnimationOptions | undefined;
  cancelled: boolean;
}

describe('DiffEngine retract deduplication, serialization, and batching', () => {
  let container: HTMLElement;
  let animRecords: MockAnimRecord[];

  function makeBlockEl(id: string, top: number, height = 52): HTMLElement {
    const el = document.createElement('div');
    el.setAttribute('data-block-id', id);
    el.className = 'vn-block';
    const content = document.createElement('div');
    content.className = 'vn-block-content';
    content.textContent = `Block ${id}`;
    el.appendChild(content);
    el.getBoundingClientRect = () =>
      ({
        top,
        left: 0,
        right: 400,
        bottom: top + height,
        width: 400,
        height,
        x: 0,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect;
    return el;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    animRecords = [];
    container = document.createElement('div');
    document.body.appendChild(container);

    Element.prototype.animate = vi.fn(function (
      this: Element,
      keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
      options?: number | KeyframeAnimationOptions,
    ) {
      const kfList = Array.isArray(keyframes) ? keyframes : [];
      const optObj = typeof options === 'number' ? { duration: options } : options;
      const record: MockAnimRecord = {
        el: this,
        keyframes: kfList,
        options: optObj,
        cancelled: false,
      };
      animRecords.push(record);
      return {
        cancel: () => {
          record.cancelled = true;
        },
        finish: vi.fn(),
        finished: Promise.resolve(),
      } as unknown as Animation;
    });

    vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue([
      { top: 10, left: 10, width: 120, height: 18, right: 130, bottom: 28 } as DOMRect,
    ] as unknown as DOMRectList);
  });

  afterEach(() => {
    container.remove();
    document.body.innerHTML = '';
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('deduplicates duplicate animateRetract calls for the same in-flight blockId', () => {
    const p0 = makeBlockEl('p0', 0);
    const r1 = makeBlockEl('r1', 52);
    const c1 = makeBlockEl('c1', 104, 120);
    container.append(p0, r1, c1);

    const engine = new DiffEngine({ getContainer: () => container });
    const onCommit1 = vi.fn(() => r1.remove());
    const onCommit2 = vi.fn();

    engine.animateRetract('r1', onCommit1);
    vi.advanceTimersByTime(200);
    engine.animateRetract('r1', onCommit2);

    // Only one strike layer should exist
    expect(r1.querySelectorAll('.vn-strike-layer')).toHaveLength(1);

    // Phase 3 at 750ms -> c1 should only receive a single translateY(-52px) animation
    vi.advanceTimersByTime(600);
    const c1AnimsAt800 = animRecords.filter((r) => r.el === c1);
    expect(c1AnimsAt800).toHaveLength(1);

    // At 1000ms -> only first commit runs; second was ignored so c1 is never animated a second time
    vi.advanceTimersByTime(300);
    expect(onCommit1).toHaveBeenCalledTimes(1);
    expect(onCommit2).not.toHaveBeenCalled();

    vi.advanceTimersByTime(500);
    expect(animRecords.filter((r) => r.el === c1)).toHaveLength(1);
    expect(c1.getAttribute('data-animating')).toBeNull();

    engine.dispose();
  });

  it('serializes staggered consecutive retracts so sibling FLIP animations never overlap', () => {
    const p0 = makeBlockEl('p0', 0);
    const r1 = makeBlockEl('r1', 52);
    const r2 = makeBlockEl('r2', 104);
    const c1 = makeBlockEl('c1', 156, 120);
    container.append(p0, r1, r2, c1);

    const engine = new DiffEngine({ getContainer: () => container });
    const events: string[] = [];

    engine.animateRetract('r1', () => {
      events.push('commit:r1');
      r1.remove();
    });

    vi.advanceTimersByTime(200);
    engine.animateRetract('r2', () => {
      events.push('commit:r2');
      r2.remove();
    });

    // At t=970ms (during r1 Phase 3, and past r2's 200+750=950ms hold),
    // r2 Phase 3 MUST wait for r1 to commit at 1000ms so c1 still has ONLY 1 active FLIP!
    vi.advanceTimersByTime(770);
    const c1AnimsAt970 = animRecords.filter((r) => r.el === c1);
    expect(c1AnimsAt970).toHaveLength(1);
    expect(c1AnimsAt970[0]!.cancelled).toBe(false);
    expect(events).toEqual([]);

    // At t=1050ms, r1 committed and was removed, first c1 animation cancelled, and r2 Phase 3 started
    vi.advanceTimersByTime(80);
    expect(events).toEqual(['commit:r1']);
    expect(c1AnimsAt970[0]!.cancelled).toBe(true);
    expect(animRecords.filter((r) => r.el === c1)).toHaveLength(2);
    expect(animRecords.filter((r) => r.el === c1)[1]!.cancelled).toBe(false);

    // At t=1300ms, r2 committed and was removed cleanly with no lingering animations
    vi.advanceTimersByTime(250);
    expect(events).toEqual(['commit:r1', 'commit:r2']);
    expect(animRecords.filter((r) => r.el === c1).every((a) => a.cancelled)).toBe(true);
    expect(c1.getAttribute('data-animating')).toBeNull();

    engine.dispose();
  });

  it('coalesces same-batch multi-retracts with cumulative sibling shift and single commit round', () => {
    const p0 = makeBlockEl('p0', 0, 52);
    const r1 = makeBlockEl('r1', 52, 52);
    const r2 = makeBlockEl('r2', 104, 52);
    const c1 = makeBlockEl('c1', 156, 120);
    container.append(p0, r1, r2, c1);

    const engine = new DiffEngine({ getContainer: () => container });
    const committed: string[] = [];

    engine.animateRetractBatch([
      {
        blockId: 'r1',
        onCommitDelete: () => {
          committed.push('r1');
          r1.remove();
        },
      },
      {
        blockId: 'r2',
        onCommitDelete: () => {
          committed.push('r2');
          r2.remove();
        },
      },
    ]);

    expect(r1.querySelectorAll('.vn-strike-layer')).toHaveLength(1);
    expect(r2.querySelectorAll('.vn-strike-layer')).toHaveLength(1);

    // At Phase 3 (t=800ms), c1 animates the FULL cumulative -104px shift in ONE animation
    vi.advanceTimersByTime(800);
    const c1Anims = animRecords.filter((r) => r.el === c1);
    expect(c1Anims).toHaveLength(1);
    expect(c1Anims[0]!.keyframes).toEqual([
      { transform: 'translateY(0)' },
      { transform: 'translateY(-104px)' },
    ]);
    // r2 also shifts -52px while fading so it stays flush under r1 and never overlaps p0
    const r2CollapseAnim = animRecords.find(
      (r) => r.el === r2 && r.keyframes.some((k) => k.transform === 'translateY(-52px)'),
    );
    expect(r2CollapseAnim).toBeDefined();

    // At t=1050ms both commit together
    vi.advanceTimersByTime(250);
    expect(committed).toEqual(['r1', 'r2']);
    expect(c1.getAttribute('data-animating')).toBeNull();

    engine.dispose();
  });

  it('delays queued retract Phase 3 until active insert FLIP completes (replace + retract)', async () => {
    let p0Top = 0;
    let r1Top: number | null = 52;
    let r1NewTop: number | null = null;
    let r2Top: number | null = 104;
    let c1Top = 156;

    const makeDynamicBlock = (id: string, getTop: () => number, height: number) => {
      const el = makeBlockEl(id, 0, height);
      el.getBoundingClientRect = () => {
        const top = getTop();
        return {
          top,
          left: 0,
          right: 400,
          bottom: top + height,
          width: 400,
          height,
          x: 0,
          y: top,
          toJSON: () => ({}),
        } as DOMRect;
      };
      return el;
    };

    const p0 = makeDynamicBlock('p0', () => p0Top, 52);
    const r1 = makeDynamicBlock('r1', () => r1Top ?? 0, 52);
    const r1New = makeDynamicBlock('r1_new', () => r1NewTop ?? 0, 174);
    const r2 = makeDynamicBlock('r2', () => r2Top ?? 0, 52);
    const c1 = makeDynamicBlock('c1', () => c1Top, 120);
    container.append(p0, r1, r2, c1);

    const engine = new DiffEngine({ getContainer: () => container });
    const events: string[] = [];

    engine.animateRetract('r1', () => {
      events.push('commit:r1');
      r1.remove();
      r1Top = null;
      r2Top = 52;
      c1Top = 104;

      engine.animateInsert('r1_new', () => {
        events.push('insert:r1_new');
        container.insertBefore(r1New, r2);
        r1NewTop = 52;
        r2Top = 226;
        c1Top = 278;
      });
    });

    engine.animateRetractBatch([
      {
        blockId: 'r2',
        onCommitDelete: () => {
          events.push('commit:r2');
          r2.remove();
          r2Top = null;
          c1Top = 226;
        },
      },
    ]);

    // At t=1000ms r1 commits, inserts r1_new (260ms FLIP on r2 & c1).
    // At t=1050ms r2 Phase 3 MUST still wait for r1_new's 260ms insert FLIP so c1's insert FLIP is not overwritten!
    await vi.advanceTimersByTimeAsync(1050);
    expect(events).toEqual(['commit:r1', 'insert:r1_new']);
    expect(r2.isConnected).toBe(true);

    const c1AnimsAt1050 = animRecords.filter((r) => r.el === c1);
    const c1ActiveInsert = c1AnimsAt1050.find(
      (a) =>
        !a.cancelled &&
        a.keyframes.some((k) => k.transform === 'translateY(-174px)'),
    );
    expect(c1ActiveInsert).toBeDefined();
    const c1SecondCollapseAt1050 = c1AnimsAt1050.find((a) =>
      a.keyframes.some((k) => k.transform === 'translateY(-52px)' && !a.cancelled),
    );
    expect(c1SecondCollapseAt1050).toBeUndefined();

    // After 260ms insert FLIP completes (t=1280ms), r2 Phase 3 starts cleanly
    await vi.advanceTimersByTimeAsync(230);
    const c1ActiveCollapse = animRecords
      .filter((r) => r.el === c1)
      .find((a) => !a.cancelled && a.keyframes.some((k) => k.transform === 'translateY(-52px)'));
    expect(c1ActiveCollapse).toBeDefined();

    // At t=1550ms r2 finishes and commits
    await vi.advanceTimersByTimeAsync(270);
    expect(events).toEqual(['commit:r1', 'insert:r1_new', 'commit:r2']);
    expect(r2.isConnected).toBe(false);
    expect(c1.getAttribute('data-animating')).toBeNull();

    // After insert-bar 900ms fade settles (t=1950ms), zero animations remain tracked
    await vi.advanceTimersByTimeAsync(400);
    const cancelledBeforeDispose = animRecords.filter((r) => r.cancelled).length;
    engine.dispose();
    expect(animRecords.filter((r) => r.cancelled).length).toBe(cancelledBeforeDispose);
  });

  it('defers animateInsert while Phase 3 collapse is active so active retract FLIP is not clobbered', () => {
    let r1Removed = false;
    let n2Inserted = false;

    const p0 = makeBlockEl('p0', 0, 52);
    const r1 = makeBlockEl('r1', 52, 52);
    const n2 = makeBlockEl('n2', 52, 52);
    const c1 = makeBlockEl('c1', 104, 120);
    c1.getBoundingClientRect = () => {
      const top = 52 + (r1Removed ? 0 : 52) + (n2Inserted ? 52 : 0);
      return {
        top,
        left: 0,
        right: 400,
        bottom: top + 120,
        width: 400,
        height: 120,
        x: 0,
        y: top,
        toJSON: () => ({}),
      } as DOMRect;
    };
    container.append(p0, r1, c1);

    const engine = new DiffEngine({ getContainer: () => container });
    const events: string[] = [];

    engine.animateRetract('r1', () => {
      events.push('commit:r1');
      r1.remove();
      r1Removed = true;
    });

    // Advance into Phase 3 (t=800ms)
    vi.advanceTimersByTime(800);
    const c1AnimsAt800 = animRecords.filter((r) => r.el === c1);
    expect(c1AnimsAt800).toHaveLength(1);
    expect(c1AnimsAt800[0]!.cancelled).toBe(false);

    // Insert arrives mid-Phase-3 -> must defer until r1 commits at 1000ms
    engine.animateInsert('n2', () => {
      events.push('insert:n2');
      p0.after(n2);
      n2Inserted = true;
    });

    expect(events).toEqual([]);
    expect(n2.isConnected).toBe(false);
    expect(animRecords.filter((r) => r.el === c1)).toHaveLength(1);
    expect(c1AnimsAt800[0]!.cancelled).toBe(false);

    // At t=1020ms r1 has committed and n2 has inserted with clean -52px -> 0 FLIP
    vi.advanceTimersByTime(220);
    expect(events).toEqual(['commit:r1', 'insert:n2']);
    expect(r1.isConnected).toBe(false);
    expect(n2.isConnected).toBe(true);
    const c1InsertFlip = animRecords
      .filter((r) => r.el === c1)
      .find((a) => a.keyframes.some((k) => k.transform === 'translateY(-52px)'));
    expect(c1InsertFlip).toBeDefined();

    engine.dispose();
  });

  it('waits for async React portal block mount before measuring FLIP deltas in animateInsert', async () => {
    let codeMounted = false;
    const p0 = makeBlockEl('p0', 0, 52);
    const r2 = makeBlockEl('r2', 52, 52);
    const c1 = makeBlockEl('c1', 104, 120);
    r2.getBoundingClientRect = () => {
      const top = codeMounted ? 230 : 52;
      return { top, left: 0, right: 400, bottom: top + 52, width: 400, height: 52, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
    };
    c1.getBoundingClientRect = () => {
      const top = codeMounted ? 282 : 104;
      return { top, left: 0, right: 400, bottom: top + 120, width: 400, height: 120, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
    };
    container.append(p0, r2, c1);

    const engine = new DiffEngine({ getContainer: () => container });

    const wrapper = document.createElement('div');
    wrapper.className = 'node-codeBlock';

    engine.animateInsert('code_1', () => {
      // TipTap ReactNodeViewRenderer inserts outer wrapper synchronously without [data-block-id]
      container.insertBefore(wrapper, r2);
    });

    // Portal mounts asynchronously on microtask with actual height
    await Promise.resolve();
    codeMounted = true;
    const inner = makeBlockEl('code_1', 52, 178);
    wrapper.appendChild(inner);

    // Flush MutationObserver microtask
    await Promise.resolve();
    await Promise.resolve();

    const r2Flip = animRecords.find(
      (r) => r.el === r2 && r.keyframes.some((k) => k.transform === 'translateY(-178px)'),
    );
    const c1Flip = animRecords.find(
      (r) => r.el === c1 && r.keyframes.some((k) => k.transform === 'translateY(-178px)'),
    );
    expect(r2Flip).toBeDefined();
    expect(c1Flip).toBeDefined();

    engine.dispose();
  });

  it('replacePendingInsert updates queued insert blockId in place while preserving queue order', () => {
    const p0 = makeBlockEl('p0', 0, 52);
    const r1 = makeBlockEl('r1', 52, 52);
    const c1 = makeBlockEl('c1', 104, 120);
    container.append(p0, r1, c1);

    const engine = new DiffEngine({ getContainer: () => container });
    const order: string[] = [];

    expect((engine as unknown as { replacePendingInsert?: (a: string, b: string) => boolean }).replacePendingInsert?.('missing', 'x')).toBeFalsy();

    engine.animateRetract('r1', () => {
      r1.remove();
    });
    vi.advanceTimersByTime(800);

    let currentId = 'x';
    engine.animateInsert('x', () => {
      order.push(currentId);
    });
    engine.animateInsert('y', () => {
      order.push('y');
    });

    expect(engine.hasPendingInsert('x')).toBe(true);
    const replaced = (engine as unknown as { replacePendingInsert: (a: string, b: string) => boolean }).replacePendingInsert('x', 'x_new');
    expect(replaced).toBe(true);
    currentId = 'x_new';

    expect(engine.hasPendingInsert('x')).toBe(false);
    expect(engine.hasPendingInsert('x_new')).toBe(true);

    vi.advanceTimersByTime(250);
    expect(order).toEqual(['x_new', 'y']);

    engine.dispose();
  });

  it('stages insertedEl opacity reveal after downward sibling FLIP clearance while keeping reducedMotion immediate', () => {
    let insertedMounted = false;
    const p0 = makeBlockEl('p0', 0, 52);
    const c1 = makeBlockEl('c1', 52, 120);
    c1.getBoundingClientRect = () => {
      const top = insertedMounted ? 230 : 52;
      return { top, left: 0, right: 400, bottom: top + 120, width: 400, height: 120, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
    };
    container.append(p0, c1);

    const engine = new DiffEngine({
      getContainer: () => container,
      reducedMotion: () => false,
    });

    const nNew = makeBlockEl('n_new', 52, 178);
    engine.animateInsert('n_new', () => {
      insertedMounted = true;
      container.insertBefore(nNew, c1);
    });

    const enterAnim = animRecords.find((r) => r.el === nNew);
    expect(enterAnim).toBeDefined();
    expect(enterAnim!.keyframes.length).toBeGreaterThanOrEqual(3);
    expect(enterAnim!.keyframes[0]).toMatchObject({ opacity: 0 });
    expect(enterAnim!.keyframes[1]).toMatchObject({ opacity: 0 });
    expect(Number(enterAnim!.keyframes[1]!.offset)).toBeGreaterThanOrEqual(0.55);
    expect(enterAnim!.keyframes[enterAnim!.keyframes.length - 1]).toMatchObject({ opacity: 1 });

    // Reduced motion remains immediate 90ms fade without staging delay
    animRecords.length = 0;
    const reducedEngine = new DiffEngine({
      getContainer: () => container,
      reducedMotion: () => true,
    });
    const nRed = makeBlockEl('n_red', 230, 52);
    reducedEngine.animateInsert('n_red', () => {
      container.appendChild(nRed);
    });
    const redAnim = animRecords.find((r) => r.el === nRed);
    expect(redAnim).toBeDefined();
    expect(redAnim!.keyframes).toEqual([{ opacity: 0 }, { opacity: 1 }]);

    engine.dispose();
    reducedEngine.dispose();
  });

  it('isRetracting reflects active retract window and clears after commit or dispose', () => {
    const p0 = makeBlockEl('p0', 0, 52);
    const r1 = makeBlockEl('r1', 52, 52);
    container.append(p0, r1);

    const engine = new DiffEngine({ getContainer: () => container });
    expect(engine.isRetracting('r1')).toBe(false);

    engine.animateRetract('r1', () => {
      r1.remove();
    });
    expect(engine.isRetracting('r1')).toBe(true);
    expect(engine.isRetracting('p0')).toBe(false);

    vi.advanceTimersByTime(800);
    expect(engine.isRetracting('r1')).toBe(true);

    vi.advanceTimersByTime(250);
    expect(engine.isRetracting('r1')).toBe(false);

    engine.animateRetract('p0', () => {
      p0.remove();
    });
    expect(engine.isRetracting('p0')).toBe(true);
    engine.dispose();
    expect(engine.isRetracting('p0')).toBe(false);
  });

  it('hasPendingWork reflects retracting, queued collapse, and deferred insert work until settled or disposed', () => {
    const p0 = makeBlockEl('p0', 0, 52);
    const r1 = makeBlockEl('r1', 52, 52);
    container.append(p0, r1);

    const engine = new DiffEngine({ getContainer: () => container });
    expect(engine.hasPendingWork()).toBe(false);

    engine.animateRetract('r1', () => {
      r1.remove();
    });
    expect(engine.hasPendingWork()).toBe(true);

    vi.advanceTimersByTime(800);
    expect(engine.hasPendingWork()).toBe(true);

    engine.animateInsert('n1', () => {
      const n1 = makeBlockEl('n1', 52, 52);
      container.appendChild(n1);
    });
    expect(engine.hasPendingWork()).toBe(true);

    vi.advanceTimersByTime(250);
    expect(engine.hasPendingWork()).toBe(false);

    engine.animateRetract('p0', () => {
      p0.remove();
    });
    expect(engine.hasPendingWork()).toBe(true);
    engine.dispose();
    expect(engine.hasPendingWork()).toBe(false);
  });

  it('does not emit unhandled AbortError rejections from trackAnim(opSet) when cancelOpAnimations cancels WAAPI animations', async () => {
    const p0 = makeBlockEl('p0', 0, 52);
    const r1 = makeBlockEl('r1', 52, 52);
    const c1 = makeBlockEl('c1', 104, 120);
    container.append(p0, r1, c1);

    Element.prototype.animate = vi.fn(() => {
      let rejectFn: ((reason?: unknown) => void) | null = null;
      const finished = new Promise<Animation>((_resolve, reject) => {
        rejectFn = reject;
      });
      return {
        cancel: () => {
          rejectFn?.(new DOMException('The animation was canceled', 'AbortError'));
        },
        finish: vi.fn(),
        finished,
      } as unknown as Animation;
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const engine = new DiffEngine({ getContainer: () => container });
      engine.animateRetractBatch([
        {
          blockId: 'r1',
          onCommitDelete: () => r1.remove(),
        },
      ]);

      await vi.advanceTimersByTimeAsync(1500);
      await Promise.resolve();
      await Promise.resolve();

      expect(unhandled).toHaveLength(0);
      engine.dispose();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
