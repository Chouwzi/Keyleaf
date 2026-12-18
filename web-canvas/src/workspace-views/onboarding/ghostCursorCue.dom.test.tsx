/// <reference types="node" />
// @vitest-environment happy-dom
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GhostCursorCue, type GhostCursorRect } from './GhostCursorCue';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement | null = null;
let root: Root | null = null;

function mount(element: ReactElement): HTMLElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(element);
  });
  return container;
}

function rerender(element: ReactElement): void {
  act(() => {
    root!.render(element);
  });
}

function dispatchWindowPointerMove(clientX: number, clientY: number): void {
  const PointerCtor = typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
  const event = new PointerCtor('pointermove', {
    clientX,
    clientY,
    bubbles: true,
  });
  window.dispatchEvent(event);
}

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
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('GhostCursorCue', () => {
  const TARGET_RECT: GhostCursorRect = {
    x: 200,
    y: 180,
    width: 120,
    height: 44,
  };

  it('obeys strict visual-only invariant across multiple animation cycles without clicking target button', () => {
    vi.useFakeTimers();
    const clickSpy = vi.fn();

    const host = mount(
      <div>
        <button type="button" onClick={clickSpy}>
          Practice action
        </button>
        <GhostCursorCue
          targetRect={TARGET_RECT}
          stepKey="create-course"
          isCoarsePointer={false}
          reducedMotion={false}
        />
      </div>,
    );

    const cursor = host.querySelector<HTMLElement>('[data-testid="onboarding-ghost-cursor"]');
    expect(cursor).not.toBeNull();
    expect(cursor?.getAttribute('aria-hidden')).toBe('true');
    expect(cursor?.classList.contains('kl-ghost-cursor')).toBe(true);
    expect(cursor?.getAttribute('data-cue-kind')).toBe('pointer');
    expect(cursor?.getAttribute('data-yielded')).toBe('false');

    // Advance across initial rAF + glide (680ms) + settle (220ms) + press/ripple + repeat cycles (5000ms total).
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(cursor?.style.transform).toBe('translate3d(260px, 202px, 0)');
    expect(cursor?.querySelector('.kl-ghost-ripple')).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(clickSpy).toHaveBeenCalledTimes(0);

    // Step change glides smoothly to next target center without clicking anything.
    const nextRect: GhostCursorRect = { x: 420, y: 300, width: 100, height: 48 };
    rerender(
      <div>
        <button type="button" onClick={clickSpy}>
          Practice action
        </button>
        <GhostCursorCue
          targetRect={nextRect}
          stepKey="start-lecture"
          isCoarsePointer={false}
          reducedMotion={false}
        />
      </div>,
    );
    expect(cursor?.style.transform).toBe('translate3d(470px, 324px, 0)');
    expect(cursor?.getAttribute('data-gliding')).toBe('true');

    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(clickSpy).toHaveBeenCalledTimes(0);
  });

  it('yields immediately when real pointer enters 72px proximity and restores after 2200ms away', () => {
    vi.useFakeTimers();

    const host = mount(
      <GhostCursorCue
        targetRect={TARGET_RECT}
        stepKey="create-course"
        isCoarsePointer={false}
        reducedMotion={false}
      />,
    );

    const cursor = host.querySelector<HTMLElement>('[data-testid="onboarding-ghost-cursor"]');
    expect(cursor?.getAttribute('data-yielded')).toBe('false');

    // Move real pointer 40px left of targetRect left edge (x=200 -> clientX=160).
    act(() => {
      dispatchWindowPointerMove(160, 202);
    });
    expect(cursor?.getAttribute('data-yielded')).toBe('true');

    // Move real pointer 300px away from targetRect right edge (x+width=320 -> clientX=620).
    act(() => {
      dispatchWindowPointerMove(620, 202);
    });

    // Still yielded before 2200ms elapses.
    act(() => {
      vi.advanceTimersByTime(1800);
    });
    expect(cursor?.getAttribute('data-yielded')).toBe('true');

    // Re-entering within 72px cancels pending restore timer.
    act(() => {
      dispatchWindowPointerMove(210, 190);
      vi.advanceTimersByTime(1000);
    });
    expect(cursor?.getAttribute('data-yielded')).toBe('true');

    // Move 300px away again and advance 2300ms -> restores cleanly.
    act(() => {
      dispatchWindowPointerMove(620, 202);
      vi.advanceTimersByTime(2300);
    });
    expect(cursor?.getAttribute('data-yielded')).toBe('false');
  });

  it('renders concentric touch tap cue with zero mouse arrow SVG when isCoarsePointer is true', () => {
    vi.useFakeTimers();

    const host = mount(
      <GhostCursorCue
        targetRect={TARGET_RECT}
        stepKey="start-lecture"
        isCoarsePointer={true}
        reducedMotion={false}
      />,
    );

    const cursor = host.querySelector<HTMLElement>('[data-testid="onboarding-ghost-cursor"]');
    expect(cursor).not.toBeNull();
    expect(cursor?.getAttribute('data-cue-kind')).toBe('touch');
    expect(cursor?.querySelector('.kl-touch-cue')).not.toBeNull();
    expect(cursor?.querySelector('.kl-touch-cue-ring')).not.toBeNull();
    expect(cursor?.querySelector('svg')).toBeNull();
    expect(cursor?.style.transform).toBe('translate3d(260px, 202px, 0)');

    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(cursor?.querySelector('.kl-touch-cue-ripple')).not.toBeNull();
  });

  it('renders inline macOS pointer SVG when isCoarsePointer is false', () => {
    const host = mount(
      <GhostCursorCue
        targetRect={TARGET_RECT}
        stepKey="create-course"
        isCoarsePointer={false}
        reducedMotion={false}
      />,
    );

    const cursor = host.querySelector<HTMLElement>('[data-testid="onboarding-ghost-cursor"]');
    expect(cursor?.getAttribute('data-cue-kind')).toBe('pointer');
    const svg = cursor?.querySelector('svg');
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute('width')).toBe('22');
    expect(svg?.getAttribute('height')).toBe('26');
    const pathEl = svg?.querySelector('path');
    expect(pathEl?.getAttribute('fill')).toBe('#0f172a');
    expect(pathEl?.getAttribute('stroke')).toBe('#ffffff');
    expect(pathEl?.getAttribute('stroke-width')).toBe('1.75');
  });

  it('renders null when reducedMotion is true or targetRect is null, and tracks same-step geometry shifts without dropping cadence', () => {
    vi.useFakeTimers();

    const host = mount(
      <GhostCursorCue
        targetRect={TARGET_RECT}
        stepKey="create-course"
        isCoarsePointer={false}
        reducedMotion={true}
      />,
    );
    expect(host.querySelector('[data-testid="onboarding-ghost-cursor"]')).toBeNull();

    rerender(
      <GhostCursorCue
        targetRect={null}
        stepKey="create-course"
        isCoarsePointer={false}
        reducedMotion={false}
      />,
    );
    expect(host.querySelector('[data-testid="onboarding-ghost-cursor"]')).toBeNull();

    // Async targetRect arrival: starts at clamped offset origin (never 0,0) and glides to target center.
    rerender(
      <GhostCursorCue
        targetRect={TARGET_RECT}
        stepKey="create-course"
        isCoarsePointer={false}
        reducedMotion={false}
      />,
    );
    const cursor = host.querySelector<HTMLElement>('[data-testid="onboarding-ghost-cursor"]');
    expect(cursor).not.toBeNull();
    expect(cursor?.style.transform).not.toBe('translate3d(0px, 0px, 0)');

    // Let initial glide start, then simulate a same-step resize/scroll shift mid-glide.
    act(() => {
      vi.advanceTimersByTime(300);
    });
    rerender(
      <GhostCursorCue
        targetRect={{ x: 240, y: 180, width: 120, height: 44 }}
        stepKey="create-course"
        isCoarsePointer={false}
        reducedMotion={false}
      />,
    );
    expect(cursor?.style.transform).toBe('translate3d(300px, 202px, 0)');

    // Advance past glide + settle -> press/ripple cadence still fires cleanly despite same-step shift.
    act(() => {
      vi.advanceTimersByTime(700);
    });
    expect(cursor?.querySelector('.kl-ghost-ripple')).not.toBeNull();
  });

  it('verifies onboardingGuide.css has zero gradients, reduced-motion guard, and Liquid Glass opaque fallback', () => {
    const cssPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      'onboardingGuide.css',
    );
    const css = fs.readFileSync(cssPath, 'utf8');

    expect(css.toLowerCase()).not.toContain('gradient(');
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    expect(css).toContain('@media (prefers-reduced-transparency: reduce), (prefers-contrast: more)');
    expect(css).toContain('background-color: var(--glass-bg-opaque);');
    expect(css).toContain('backdrop-filter: none;');
    expect(css).toContain('-webkit-backdrop-filter: none;');
    expect(css).toContain('border: 1.5px solid var(--border-strong);');
    expect(css).toContain('rgba(15, 23, 42, 0.34)');
    expect(css).toContain('rgba(0, 0, 0, 0.56)');
    expect(css).toContain('2px solid var(--accent)');
    expect(css).toContain('0 0 0 4px var(--accent-soft-alpha)');
    expect(css).toContain('.kl-onboarding-invite-shell');
    expect(css).toContain('.kl-onboarding-portal');
    expect(css).toContain('.kl-onboarding-beak');
    expect(css).toContain('.kl-onboarding-dots');
    expect(css).toContain('.kl-ghost-cursor');
    expect(css).toContain('.kl-ghost-ripple');
    expect(css).toContain('.kl-touch-cue');
  });
});
