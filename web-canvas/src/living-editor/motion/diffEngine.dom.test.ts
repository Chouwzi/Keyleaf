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
});
