// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScrollAnchorController } from './scrollAnchor';

function createScrollFixture(initialScrollHeight = 2400, clientHeight = 500) {
  const scrollEl = document.createElement('div');
  const contentEl = document.createElement('div');
  scrollEl.appendChild(contentEl);
  document.body.appendChild(scrollEl);

  let scrollHeight = initialScrollHeight;
  let scrollTop = 0;

  Object.defineProperty(scrollEl, 'scrollHeight', {
    get: () => scrollHeight,
    configurable: true,
  });
  Object.defineProperty(scrollEl, 'clientHeight', {
    get: () => clientHeight,
    configurable: true,
  });
  Object.defineProperty(scrollEl, 'scrollTop', {
    get: () => scrollTop,
    set: (v: number) => {
      scrollTop = v;
    },
    configurable: true,
  });

  const scrollToSpy = vi.fn((opts?: ScrollToOptions | number) => {
    if (typeof opts === 'object' && opts && typeof opts.top === 'number') {
      if (opts.behavior !== 'smooth') {
        scrollTop = Math.max(0, Math.min(opts.top, scrollHeight - clientHeight));
      }
    }
  });
  scrollEl.scrollTo = scrollToSpy as unknown as typeof scrollEl.scrollTo;

  return {
    scrollEl,
    contentEl,
    scrollToSpy,
    getScrollTop: () => scrollTop,
    setScrollTop: (v: number) => {
      scrollTop = v;
    },
    setScrollHeight: (h: number) => {
      scrollHeight = h;
    },
  };
}

describe('ScrollAnchorController smooth scroll & followingBottom', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('keeps pinned=true without flickering during smooth scroll frames and restores followingBottom at bottom', () => {
    let resizeCb: ResizeObserverCallback = () => {};
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCb = cb;
      }
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    }
    vi.stubGlobal('ResizeObserver', MockResizeObserver);

    const fixture = createScrollFixture(2400, 500);
    const onPinnedChange = vi.fn();
    const ctrl = new ScrollAnchorController({
      scrollElement: fixture.scrollEl,
      contentElement: fixture.contentEl,
      liveMode: true,
      onPinnedChange,
    });

    // User scrolls up -> unpinned
    fixture.setScrollTop(40);
    fixture.scrollEl.dispatchEvent(new Event('scroll'));
    expect(ctrl.isPinned()).toBe(false);
    expect(onPinnedChange).toHaveBeenLastCalledWith(false);
    onPinnedChange.mockClear();

    // User clicks Jump to live -> smooth scroll starts
    ctrl.scrollToBottom('smooth');
    expect(ctrl.isPinned()).toBe(true);
    expect(onPinnedChange).toHaveBeenCalledWith(true);
    onPinnedChange.mockClear();

    // Intermediate smooth scroll frames must NOT flicker pinned=false
    for (const y of [50, 180, 640, 1250, 1850]) {
      fixture.setScrollTop(y);
      fixture.scrollEl.dispatchEvent(new Event('scroll'));
      expect(ctrl.isPinned()).toBe(true);
    }
    expect(onPinnedChange).not.toHaveBeenCalledWith(false);

    // Final frame reaches distFromBottom <= 32 (1900 = 2400 - 500)
    fixture.setScrollTop(1900);
    fixture.scrollEl.dispatchEvent(new Event('scroll'));
    expect(ctrl.isPinned()).toBe(true);

    // followingBottom MUST be active now so ResizeObserver growth auto-scrolls
    fixture.scrollToSpy.mockClear();
    fixture.setScrollHeight(2700);
    resizeCb([], {} as ResizeObserver);
    expect(fixture.scrollToSpy).toHaveBeenCalledWith(
      expect.objectContaining({ top: 2700, behavior: 'auto' }),
    );

    ctrl.dispose();
  });

  it('aborts smooth scroll and unpins only when user actively scrolls upward mid-scroll', () => {
    const fixture = createScrollFixture(2400, 500);
    const onPinnedChange = vi.fn();
    const ctrl = new ScrollAnchorController({
      scrollElement: fixture.scrollEl,
      contentElement: fixture.contentEl,
      liveMode: true,
      onPinnedChange,
    });

    fixture.setScrollTop(40);
    fixture.scrollEl.dispatchEvent(new Event('scroll'));
    onPinnedChange.mockClear();

    ctrl.scrollToBottom('smooth');
    onPinnedChange.mockClear();

    // Downward progress stays pinned
    fixture.setScrollTop(320);
    fixture.scrollEl.dispatchEvent(new Event('scroll'));
    expect(ctrl.isPinned()).toBe(true);

    // Active upward scroll aborts smooth scroll and unpins
    fixture.setScrollTop(280);
    fixture.scrollEl.dispatchEvent(new Event('scroll'));
    expect(ctrl.isPinned()).toBe(false);
    expect(onPinnedChange).toHaveBeenCalledWith(false);

    // Subsequent live content mutation does not hijack scroll once aborted
    fixture.scrollToSpy.mockClear();
    fixture.setScrollHeight(2600);
    ctrl.notifyContentMutated(true);
    expect(fixture.scrollToSpy).not.toHaveBeenCalled();

    ctrl.dispose();
  });

  it('re-targets smooth scroll when notifyContentMutated(true) or ResizeObserver fires mid-smooth-scroll', () => {
    let resizeCb: ResizeObserverCallback = () => {};
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCb = cb;
      }
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    }
    vi.stubGlobal('ResizeObserver', MockResizeObserver);

    const fixture = createScrollFixture(2400, 500);
    const onPinnedChange = vi.fn();
    const ctrl = new ScrollAnchorController({
      scrollElement: fixture.scrollEl,
      contentElement: fixture.contentEl,
      liveMode: true,
      onPinnedChange,
    });

    fixture.setScrollTop(40);
    fixture.scrollEl.dispatchEvent(new Event('scroll'));
    ctrl.scrollToBottom('smooth');
    onPinnedChange.mockClear();
    fixture.scrollToSpy.mockClear();

    // Mid-scroll frame at y=220
    fixture.setScrollTop(220);
    fixture.scrollEl.dispatchEvent(new Event('scroll'));

    // Live ApplyPatchOps insert grows scrollHeight from 2400 -> 2800
    fixture.setScrollHeight(2800);
    ctrl.notifyContentMutated(true);
    expect(fixture.scrollToSpy).toHaveBeenCalledWith(
      expect.objectContaining({ top: 2800, behavior: 'smooth' }),
    );
    expect(ctrl.isPinned()).toBe(true);
    expect(onPinnedChange).not.toHaveBeenCalledWith(false);

    // ResizeObserver portal expansion mid-smooth-scroll also re-targets smoothly
    fixture.scrollToSpy.mockClear();
    fixture.setScrollHeight(2950);
    resizeCb([], {} as ResizeObserver);
    expect(fixture.scrollToSpy).toHaveBeenCalledWith(
      expect.objectContaining({ top: 2950, behavior: 'smooth' }),
    );
    expect(ctrl.isPinned()).toBe(true);

    ctrl.dispose();
  });

  it('restores followingBottom=true when manual scroll returns to distFromBottom <= 32', () => {
    let resizeCb: ResizeObserverCallback = () => {};
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCb = cb;
      }
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    }
    vi.stubGlobal('ResizeObserver', MockResizeObserver);

    const fixture = createScrollFixture(2000, 500);
    const onPinnedChange = vi.fn();
    const ctrl = new ScrollAnchorController({
      scrollElement: fixture.scrollEl,
      contentElement: fixture.contentEl,
      liveMode: true,
      onPinnedChange,
    });

    // Scroll up (unpins & clears followingBottom)
    fixture.setScrollTop(100);
    fixture.scrollEl.dispatchEvent(new Event('scroll'));
    expect(ctrl.isPinned()).toBe(false);

    // Manually scroll back to bottom (distFromBottom = 10 <= 32)
    fixture.setScrollTop(1490);
    fixture.scrollEl.dispatchEvent(new Event('scroll'));
    expect(ctrl.isPinned()).toBe(true);

    // Subsequent ResizeObserver expansion MUST follow bottom
    fixture.scrollToSpy.mockClear();
    fixture.setScrollHeight(2300);
    resizeCb([], {} as ResizeObserver);
    expect(fixture.scrollToSpy).toHaveBeenCalledWith(
      expect.objectContaining({ top: 2300, behavior: 'auto' }),
    );

    ctrl.dispose();
  });

  it('aborts smooth scroll on upward wheel event mid-scroll', () => {
    const fixture = createScrollFixture(2400, 500);
    const onPinnedChange = vi.fn();
    const ctrl = new ScrollAnchorController({
      scrollElement: fixture.scrollEl,
      contentElement: fixture.contentEl,
      liveMode: true,
      onPinnedChange,
    });

    fixture.setScrollTop(40);
    fixture.scrollEl.dispatchEvent(new Event('scroll'));
    ctrl.scrollToBottom('smooth');
    onPinnedChange.mockClear();

    fixture.setScrollTop(300);
    fixture.scrollEl.dispatchEvent(new Event('scroll'));
    expect(ctrl.isPinned()).toBe(true);

    fixture.scrollEl.dispatchEvent(new WheelEvent('wheel', { deltaY: -40 }));
    expect(ctrl.isPinned()).toBe(false);
    expect(onPinnedChange).toHaveBeenCalledWith(false);

    ctrl.dispose();
  });

  it('aborts smooth scroll and unpins on touchstart mid-scroll when distFromBottom > 32', () => {
    const fixture = createScrollFixture(2400, 500);
    const onPinnedChange = vi.fn();
    const ctrl = new ScrollAnchorController({
      scrollElement: fixture.scrollEl,
      contentElement: fixture.contentEl,
      liveMode: true,
      onPinnedChange,
    });

    fixture.setScrollTop(40);
    fixture.scrollEl.dispatchEvent(new Event('scroll'));
    ctrl.scrollToBottom('smooth');
    onPinnedChange.mockClear();

    fixture.setScrollTop(300);
    fixture.scrollEl.dispatchEvent(new Event('scroll'));
    expect(ctrl.isPinned()).toBe(true);

    fixture.scrollEl.dispatchEvent(new Event('touchstart'));
    expect(ctrl.isPinned()).toBe(false);
    expect(onPinnedChange).toHaveBeenCalledWith(false);

    // Subsequent live mutation does not hijack scroll once touch-aborted
    fixture.scrollToSpy.mockClear();
    fixture.setScrollHeight(2600);
    ctrl.notifyContentMutated(true);
    expect(fixture.scrollToSpy).not.toHaveBeenCalled();

    ctrl.dispose();
  });

  it('does not unpin on touchstart mid-scroll when already within 32px of bottom', () => {
    const fixture = createScrollFixture(2400, 500);
    const onPinnedChange = vi.fn();
    const ctrl = new ScrollAnchorController({
      scrollElement: fixture.scrollEl,
      contentElement: fixture.contentEl,
      liveMode: true,
      onPinnedChange,
    });

    fixture.setScrollTop(40);
    fixture.scrollEl.dispatchEvent(new Event('scroll'));
    ctrl.scrollToBottom('smooth');
    onPinnedChange.mockClear();

    // Still at y=1880 -> distFromBottom = 2400 - 1880 - 500 = 20 <= 32
    fixture.setScrollTop(1880);
    fixture.scrollEl.dispatchEvent(new Event('touchstart'));
    expect(ctrl.isPinned()).toBe(true);
    expect(onPinnedChange).not.toHaveBeenCalledWith(false);

    ctrl.dispose();
  });

  it('restoreAnchor scrolls target block into center after 2 rAFs and updates pinned=false when scrolled above bottom', () => {
    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    const fixture = createScrollFixture(2400, 500);
    const blockEl = document.createElement('div');
    blockEl.setAttribute('data-block-id', 'blk_mid');
    const scrollIntoViewMock = vi.fn(() => {
      fixture.setScrollTop(900);
    });
    blockEl.scrollIntoView = scrollIntoViewMock;
    fixture.contentEl.appendChild(blockEl);

    const onPinnedChange = vi.fn();
    const ctrl = new ScrollAnchorController({
      scrollElement: fixture.scrollEl,
      contentElement: fixture.contentEl,
      liveMode: true,
      onPinnedChange,
    });

    ctrl.restoreAnchor('blk_mid');
    expect(scrollIntoViewMock).not.toHaveBeenCalled();
    expect(rafQueue).toHaveLength(1);

    rafQueue.shift()!(performance.now());
    expect(scrollIntoViewMock).not.toHaveBeenCalled();
    expect(rafQueue).toHaveLength(1);

    rafQueue.shift()!(performance.now());
    expect(scrollIntoViewMock).toHaveBeenCalledWith({
      behavior: 'auto',
      block: 'center',
    });
    expect(ctrl.isPinned()).toBe(false);
    expect(onPinnedChange).toHaveBeenLastCalledWith(false);

    ctrl.dispose();
  });

  it('reschedules pending SaveAnchor debounce when a new scroll event occurs before 300ms elapses', () => {
    vi.useFakeTimers();
    let ioCallback: IntersectionObserverCallback = () => {};
    class MockIntersectionObserver {
      constructor(cb: IntersectionObserverCallback) {
        ioCallback = cb;
      }
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    }
    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);

    const fixture = createScrollFixture(2400, 500);
    const b1 = document.createElement('div');
    b1.setAttribute('data-block-id', 'b_old');
    const b2 = document.createElement('div');
    b2.setAttribute('data-block-id', 'b_new');
    fixture.contentEl.appendChild(b1);
    fixture.contentEl.appendChild(b2);

    const onSaveAnchor = vi.fn();
    const ctrl = new ScrollAnchorController({
      scrollElement: fixture.scrollEl,
      contentElement: fixture.contentEl,
      liveMode: true,
      onPinnedChange: vi.fn(),
      onSaveAnchor,
    });

    // Initial intersection sees b_old
    ioCallback(
      [{ target: b1, isIntersecting: true } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );

    // At 250ms (before 300ms fires), user scrolls -> timer must debounce from scroll
    vi.advanceTimersByTime(250);
    fixture.setScrollTop(400);
    fixture.scrollEl.dispatchEvent(new Event('scroll'));

    // At 300ms total (50ms after scroll), stale b_old must NOT have fired yet
    vi.advanceTimersByTime(50);
    expect(onSaveAnchor).not.toHaveBeenCalled();

    // IntersectionObserver updates visible block to b_new
    ioCallback(
      [
        { target: b1, isIntersecting: false } as unknown as IntersectionObserverEntry,
        { target: b2, isIntersecting: true } as unknown as IntersectionObserverEntry,
      ],
      {} as IntersectionObserver,
    );

    vi.advanceTimersByTime(300);
    expect(onSaveAnchor).toHaveBeenCalledTimes(1);
    expect(onSaveAnchor).toHaveBeenCalledWith('b_new');

    ctrl.dispose();
  });

  it('settles interrupted smooth scroll in ~180ms on Safari < 26.2 when onscrollend is absent (instead of 1500ms)', () => {
    vi.useFakeTimers();
    const hadOnScrollEnd = 'onscrollend' in window;
    const prevDescriptor = Object.getOwnPropertyDescriptor(window, 'onscrollend');
    delete (window as unknown as Record<string, unknown>).onscrollend;
    expect('onscrollend' in window).toBe(false);

    try {
      const fixture = createScrollFixture(2400, 500);
      const onPinnedChange = vi.fn();
      const ctrl = new ScrollAnchorController({
        scrollElement: fixture.scrollEl,
        contentElement: fixture.contentEl,
        liveMode: true,
        onPinnedChange,
      });

      fixture.setScrollTop(40);
      fixture.scrollEl.dispatchEvent(new Event('scroll'));
      expect(ctrl.isPinned()).toBe(false);
      onPinnedChange.mockClear();

      // Start smooth scroll to bottom; emit frames at t=0, t=60, t=120 then stall mid-page at y=400
      ctrl.scrollToBottom('smooth');
      expect(ctrl.isPinned()).toBe(true);
      onPinnedChange.mockClear();

      fixture.setScrollTop(160);
      fixture.scrollEl.dispatchEvent(new Event('scroll'));
      vi.advanceTimersByTime(60);

      fixture.setScrollTop(280);
      fixture.scrollEl.dispatchEvent(new Event('scroll'));
      vi.advanceTimersByTime(60);

      fixture.setScrollTop(400);
      fixture.scrollEl.dispatchEvent(new Event('scroll'));

      // 170ms after final scroll frame -> still debouncing, not prematurely unpinned
      vi.advanceTimersByTime(170);
      expect(ctrl.isPinned()).toBe(true);
      expect(onPinnedChange).not.toHaveBeenCalledWith(false);

      // At 180ms idle (t=300ms total, well before 1500ms fallback) -> settles and unpins cleanly
      vi.advanceTimersByTime(15);
      expect(ctrl.isPinned()).toBe(false);
      expect(onPinnedChange).toHaveBeenCalledWith(false);

      ctrl.dispose();
    } finally {
      if (hadOnScrollEnd && prevDescriptor) {
        Object.defineProperty(window, 'onscrollend', prevDescriptor);
      } else if (hadOnScrollEnd) {
        (window as unknown as Record<string, unknown>).onscrollend = null;
      }
    }
  });

  it('does not trigger 180ms scrollend fallback when native onscrollend is supported', () => {
    vi.useFakeTimers();
    const hadOnScrollEnd = 'onscrollend' in window;
    const prevDescriptor = Object.getOwnPropertyDescriptor(window, 'onscrollend');
    Object.defineProperty(window, 'onscrollend', {
      value: null,
      configurable: true,
      writable: true,
    });
    expect('onscrollend' in window).toBe(true);

    try {
      const fixture = createScrollFixture(2400, 500);
      const onPinnedChange = vi.fn();
      const ctrl = new ScrollAnchorController({
        scrollElement: fixture.scrollEl,
        contentElement: fixture.contentEl,
        liveMode: true,
        onPinnedChange,
      });

      fixture.setScrollTop(40);
      fixture.scrollEl.dispatchEvent(new Event('scroll'));
      ctrl.scrollToBottom('smooth');
      onPinnedChange.mockClear();

      fixture.setScrollTop(300);
      fixture.scrollEl.dispatchEvent(new Event('scroll'));

      // Native scrollend supported -> 250ms idle does NOT prematurely abort smooth scroll
      vi.advanceTimersByTime(250);
      expect(ctrl.isPinned()).toBe(true);
      expect(onPinnedChange).not.toHaveBeenCalledWith(false);

      // Native scrollend event settles immediately
      fixture.scrollEl.dispatchEvent(new Event('scrollend'));
      expect(ctrl.isPinned()).toBe(false);
      expect(onPinnedChange).toHaveBeenCalledWith(false);

      ctrl.dispose();
    } finally {
      if (hadOnScrollEnd && prevDescriptor) {
        Object.defineProperty(window, 'onscrollend', prevDescriptor);
      } else {
        delete (window as unknown as Record<string, unknown>).onscrollend;
      }
    }
  });

  it('keeps bottom-follow pinned when browser scroll-anchoring nudges scrollTop downward during async portal expansion, while upward user scroll still unpins', () => {
    let resizeCb: ResizeObserverCallback = () => {};
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCb = cb;
      }
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', MockResizeObserver);

    const fixture = createScrollFixture(648, 624);
    const onPinnedChange = vi.fn();
    const ctrl = new ScrollAnchorController({
      scrollElement: fixture.scrollEl,
      contentElement: fixture.contentEl,
      liveMode: true,
      onPinnedChange,
    });

    // Initial auto-snap after cross-lecture content swap sets programmatic target = 24
    ctrl.scrollToBottom('auto');
    expect(fixture.getScrollTop()).toBe(24);
    expect(ctrl.isPinned()).toBe(true);
    onPinnedChange.mockClear();

    // Async React NodeView portals expand content height and CSS scroll-anchoring nudges scrollTop downward (24 -> 40)
    fixture.setScrollHeight(2053);
    fixture.setScrollTop(40);
    fixture.scrollEl.dispatchEvent(new Event('scroll'));

    expect(ctrl.isPinned()).toBe(true);
    expect(onPinnedChange).not.toHaveBeenCalledWith(false);

    // ResizeObserver callback completes the snap to the expanded bottom
    resizeCb([], {} as ResizeObserver);
    expect(fixture.getScrollTop()).toBe(2053 - 624);
    expect(ctrl.isPinned()).toBe(true);

    // An upward user scroll during a programmatic bottom-follow window must still unpin immediately
    ctrl.scrollToBottom('auto');
    fixture.setScrollHeight(2600);
    fixture.setScrollTop(100);
    fixture.scrollEl.dispatchEvent(new Event('scroll'));

    expect(ctrl.isPinned()).toBe(false);
    expect(onPinnedChange).toHaveBeenCalledWith(false);

    ctrl.dispose();
    vi.unstubAllGlobals();
  });
});
