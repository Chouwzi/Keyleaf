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
});
