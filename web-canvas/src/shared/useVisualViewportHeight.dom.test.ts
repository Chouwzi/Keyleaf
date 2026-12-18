// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  resolveVisualViewportHeightCss,
  syncVisualViewportHeight,
  useVisualViewportHeight,
  VIEWPORT_HEIGHT_CSS_VAR,
} from './useVisualViewportHeight';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function createMockVisualViewport(initialHeight: number) {
  const listeners = new Map<string, Set<EventListener>>();
  let height = initialHeight;

  const vv = {
    get height() {
      return height;
    },
    setHeight(next: number) {
      height = next;
    },
    addEventListener: vi.fn((type: string, listener: EventListener) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(listener);
    }),
    removeEventListener: vi.fn((type: string, listener: EventListener) => {
      listeners.get(type)?.delete(listener);
    }),
    dispatch(type: string) {
      for (const listener of listeners.get(type) ?? []) {
        listener(new Event(type));
      }
    },
  };

  return vv;
}

describe('useVisualViewportHeight & syncVisualViewportHeight', () => {
  const originalVisualViewport = Object.getOwnPropertyDescriptor(window, 'visualViewport');
  let container: HTMLElement | null = null;
  let root: Root | null = null;

  afterEach(() => {
    if (root) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    if (container) {
      container.remove();
      container = null;
    }
    document.documentElement.style.removeProperty(VIEWPORT_HEIGHT_CSS_VAR);
    if (originalVisualViewport) {
      Object.defineProperty(window, 'visualViewport', originalVisualViewport);
    } else {
      delete (window as unknown as Record<string, unknown>).visualViewport;
    }
    vi.restoreAllMocks();
  });

  it('falls back to 100dvh when visualViewport is unavailable or reports non-positive height', () => {
    expect(resolveVisualViewportHeightCss(null)).toBe('100dvh');
    expect(resolveVisualViewportHeightCss({ visualViewport: null } as unknown as Window)).toBe('100dvh');
    expect(
      resolveVisualViewportHeightCss({
        visualViewport: { height: 0 } as VisualViewport,
      }),
    ).toBe('100dvh');
    expect(
      resolveVisualViewportHeightCss({
        visualViewport: { height: Number.NaN } as VisualViewport,
      }),
    ).toBe('100dvh');
  });

  it('syncs --vn-viewport-height from window.visualViewport.height on resize/scroll and cleans up listeners', () => {
    const mockVv = createMockVisualViewport(844);
    Object.defineProperty(window, 'visualViewport', {
      value: mockVv,
      configurable: true,
    });

    const cleanup = syncVisualViewportHeight(window, document);
    expect(document.documentElement.style.getPropertyValue(VIEWPORT_HEIGHT_CSS_VAR)).toBe('844px');

    // Simulate iOS software keyboard opening (visualViewport shrinks from 844 -> 512.5)
    mockVv.setHeight(512.5);
    mockVv.dispatch('resize');
    expect(document.documentElement.style.getPropertyValue(VIEWPORT_HEIGHT_CSS_VAR)).toBe('512.5px');

    // Simulate visualViewport scroll adjustment on keyboard dismiss
    mockVv.setHeight(844);
    mockVv.dispatch('scroll');
    expect(document.documentElement.style.getPropertyValue(VIEWPORT_HEIGHT_CSS_VAR)).toBe('844px');

    cleanup();
    expect(mockVv.removeEventListener).toHaveBeenCalledWith('resize', expect.any(Function));
    expect(mockVv.removeEventListener).toHaveBeenCalledWith('scroll', expect.any(Function));
    expect(document.documentElement.style.getPropertyValue(VIEWPORT_HEIGHT_CSS_VAR)).toBe('');
  });

  it('syncs --vn-viewport-height automatically when mounted via useVisualViewportHeight hook', () => {
    const mockVv = createMockVisualViewport(667);
    Object.defineProperty(window, 'visualViewport', {
      value: mockVv,
      configurable: true,
    });

    function TestHost() {
      useVisualViewportHeight();
      return createElement('div', { 'data-testid': 'vp-host' });
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(createElement(TestHost));
    });
    expect(document.documentElement.style.getPropertyValue(VIEWPORT_HEIGHT_CSS_VAR)).toBe('667px');

    mockVv.setHeight(390);
    act(() => {
      mockVv.dispatch('resize');
    });
    expect(document.documentElement.style.getPropertyValue(VIEWPORT_HEIGHT_CSS_VAR)).toBe('390px');
  });
});
