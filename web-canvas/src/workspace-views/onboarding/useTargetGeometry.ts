import { useLayoutEffect, useState, type RefObject } from 'react';
import type {
  CardPlacement,
  MobileDockPosition,
  RectBox,
  SpotlightLayout,
} from './onboardingTypes';

const CUTOUT_PADDING_PX = 8;
const POPOVER_GAP_PX = 14;
const VIEWPORT_MARGIN_PX = 12;
const BEAK_INSET_PX = 22;
const MOBILE_BOTTOM_COLLISION_PX = 210;
const MOBILE_TOP_DOCK_PX = 64;
const MOBILE_BOTTOM_DOCK_OFFSET_PX = 14;
const DEFAULT_TARGET_RADIUS_PX = 12;
const DEFAULT_DESKTOP_CARD_WIDTH_PX = 308;
const DEFAULT_MOBILE_CARD_MAX_WIDTH_PX = 440;
const DEFAULT_CARD_HEIGHT_PX = 184;

export type ComputeSpotlightLayoutParams = Readonly<{
  targetRect: RectBox;
  targetRadiusPx: number;
  cardSize: Readonly<{ width: number; height: number }>;
  viewport: Readonly<{ width: number; height: number }>;
  isCompact: boolean;
}>;

export type UseTargetGeometryParams = Readonly<{
  targetId: string | null;
  active: boolean;
  isCompact: boolean;
  cardRef: RefObject<HTMLElement | null>;
}>;

export type TargetGeometryResult = Readonly<{
  targetRect: RectBox | null;
  layout: SpotlightLayout | null;
  targetElement: HTMLElement | null;
}>;

const EMPTY_GEOMETRY: TargetGeometryResult = {
  targetRect: null,
  layout: null,
  targetElement: null,
};

function clamp(value: number, min: number, max: number): number {
  if (max < min) {
    return min;
  }
  return Math.min(max, Math.max(min, value));
}

function escapeSelectorValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, '\\$&');
}

function findTargetElement(targetId: string): HTMLElement | null {
  if (typeof document === 'undefined') {
    return null;
  }
  const escaped = escapeSelectorValue(targetId);
  return document.querySelector<HTMLElement>(`[data-onboarding-target="${escaped}"]`);
}

function readBorderRadiusPx(element: HTMLElement): number {
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return DEFAULT_TARGET_RADIUS_PX;
  }
  const ownRadius = Number.parseFloat(window.getComputedStyle(element).borderTopLeftRadius);
  if (Number.isFinite(ownRadius) && ownRadius > 0) {
    return ownRadius;
  }
  const innerVisual = element.firstElementChild;
  if (innerVisual instanceof HTMLElement) {
    const childRadius = Number.parseFloat(window.getComputedStyle(innerVisual).borderTopLeftRadius);
    if (Number.isFinite(childRadius) && childRadius > 0) {
      return childRadius;
    }
  }
  return Number.isFinite(ownRadius) ? ownRadius : DEFAULT_TARGET_RADIUS_PX;
}

function readViewportSize(): Readonly<{ width: number; height: number }> {
  const vv = window.visualViewport;
  const width =
    vv && Number.isFinite(vv.width) && vv.width > 0 ? vv.width : window.innerWidth;
  const height =
    vv && Number.isFinite(vv.height) && vv.height > 0 ? vv.height : window.innerHeight;
  return { width, height };
}

function rectsEqual(a: RectBox | null, b: RectBox | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function layoutsEqual(a: SpotlightLayout | null, b: SpotlightLayout | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.cutout.x === b.cutout.x &&
    a.cutout.y === b.cutout.y &&
    a.cutout.width === b.cutout.width &&
    a.cutout.height === b.cutout.height &&
    a.cutout.radius === b.cutout.radius &&
    a.cardTop === b.cardTop &&
    a.cardLeft === b.cardLeft &&
    a.placement === b.placement &&
    a.beakOffset === b.beakOffset &&
    a.mobileDock === b.mobileDock
  );
}

function geometriesEqual(a: TargetGeometryResult, b: TargetGeometryResult): boolean {
  return (
    a.targetElement === b.targetElement &&
    rectsEqual(a.targetRect, b.targetRect) &&
    layoutsEqual(a.layout, b.layout)
  );
}

function isInternalOverlayNode(node: Node): boolean {
  const element = node instanceof Element ? node : node.parentElement;
  if (!element) {
    return false;
  }
  return (
    element.closest(
      '.kl-ghost-cursor, .kl-onboarding-scrim, .kl-onboarding-halo, .kl-onboarding-card',
    ) !== null
  );
}

export function computeSpotlightLayout(params: ComputeSpotlightLayoutParams): SpotlightLayout {
  const { targetRect, targetRadiusPx, cardSize, viewport, isCompact } = params;
  const viewportWidth = Math.max(0, viewport.width);
  const viewportHeight = Math.max(0, viewport.height);
  const cardWidth = Math.max(0, cardSize.width);
  const cardHeight = Math.max(0, cardSize.height);

  const cutoutLeft = clamp(targetRect.x - CUTOUT_PADDING_PX, 0, viewportWidth);
  const cutoutTop = clamp(targetRect.y - CUTOUT_PADDING_PX, 0, viewportHeight);
  const cutoutRight = clamp(
    targetRect.x + targetRect.width + CUTOUT_PADDING_PX,
    cutoutLeft,
    viewportWidth,
  );
  const cutoutBottom = clamp(
    targetRect.y + targetRect.height + CUTOUT_PADDING_PX,
    cutoutTop,
    viewportHeight,
  );
  const clampedTargetRadius = clamp(
    Number.isFinite(targetRadiusPx) ? targetRadiusPx : DEFAULT_TARGET_RADIUS_PX,
    10,
    24,
  );
  const cutout = {
    x: cutoutLeft,
    y: cutoutTop,
    width: Math.max(0, cutoutRight - cutoutLeft),
    height: Math.max(0, cutoutBottom - cutoutTop),
    radius: clampedTargetRadius + 6,
  };

  const targetCenterX = targetRect.x + targetRect.width / 2;
  const targetCenterY = targetRect.y + targetRect.height / 2;
  const mobileDock: MobileDockPosition =
    cutout.y + cutout.height > viewportHeight - MOBILE_BOTTOM_COLLISION_PX ? 'top' : 'bottom';

  if (isCompact) {
    const effectiveCardWidth = Math.min(
      cardWidth,
      Math.max(0, viewportWidth - VIEWPORT_MARGIN_PX * 2),
    );
    const cardLeft = clamp(
      (viewportWidth - effectiveCardWidth) / 2,
      VIEWPORT_MARGIN_PX,
      Math.max(VIEWPORT_MARGIN_PX, viewportWidth - VIEWPORT_MARGIN_PX - effectiveCardWidth),
    );
    const rawCardTop =
      mobileDock === 'top'
        ? MOBILE_TOP_DOCK_PX
        : viewportHeight - cardHeight - MOBILE_BOTTOM_DOCK_OFFSET_PX;
    const cardTop = clamp(
      rawCardTop,
      VIEWPORT_MARGIN_PX,
      Math.max(VIEWPORT_MARGIN_PX, viewportHeight - VIEWPORT_MARGIN_PX - cardHeight),
    );
    const beakOffset = clamp(
      targetCenterX - cardLeft,
      BEAK_INSET_PX,
      Math.max(BEAK_INSET_PX, effectiveCardWidth - BEAK_INSET_PX),
    );
    return {
      cutout,
      cardTop,
      cardLeft,
      placement: mobileDock === 'top' ? 'top' : 'bottom',
      beakOffset,
      mobileDock,
    };
  }

  const spaceBottom =
    viewportHeight - (cutout.y + cutout.height) - POPOVER_GAP_PX - VIEWPORT_MARGIN_PX;
  const spaceTop = cutout.y - POPOVER_GAP_PX - VIEWPORT_MARGIN_PX;
  const spaceRight =
    viewportWidth - (cutout.x + cutout.width) - POPOVER_GAP_PX - VIEWPORT_MARGIN_PX;
  const spaceLeft = cutout.x - POPOVER_GAP_PX - VIEWPORT_MARGIN_PX;

  let placement: CardPlacement;
  if (spaceBottom >= cardHeight) {
    placement = 'bottom';
  } else if (spaceTop >= cardHeight) {
    placement = 'top';
  } else if (spaceRight >= cardWidth) {
    placement = 'right';
  } else if (spaceLeft >= cardWidth) {
    placement = 'left';
  } else {
    const candidates: readonly (readonly [CardPlacement, number])[] = [
      ['bottom', spaceBottom],
      ['top', spaceTop],
      ['right', spaceRight],
      ['left', spaceLeft],
    ];
    let best = candidates[0]!;
    for (const candidate of candidates) {
      if (candidate[1] > best[1]) {
        best = candidate;
      }
    }
    placement = best[0];
  }

  const maxCardLeft = Math.max(VIEWPORT_MARGIN_PX, viewportWidth - VIEWPORT_MARGIN_PX - cardWidth);
  const maxCardTop = Math.max(VIEWPORT_MARGIN_PX, viewportHeight - VIEWPORT_MARGIN_PX - cardHeight);

  if (placement === 'bottom' || placement === 'top') {
    const rawCardTop =
      placement === 'bottom'
        ? cutout.y + cutout.height + POPOVER_GAP_PX
        : cutout.y - POPOVER_GAP_PX - cardHeight;
    const cardTop = clamp(rawCardTop, VIEWPORT_MARGIN_PX, maxCardTop);
    const cardLeft = clamp(targetCenterX - cardWidth / 2, VIEWPORT_MARGIN_PX, maxCardLeft);
    const beakOffset = clamp(
      targetCenterX - cardLeft,
      BEAK_INSET_PX,
      Math.max(BEAK_INSET_PX, cardWidth - BEAK_INSET_PX),
    );
    return {
      cutout,
      cardTop,
      cardLeft,
      placement,
      beakOffset,
      mobileDock,
    };
  }

  const rawCardLeft =
    placement === 'right'
      ? cutout.x + cutout.width + POPOVER_GAP_PX
      : cutout.x - POPOVER_GAP_PX - cardWidth;
  const cardLeft = clamp(rawCardLeft, VIEWPORT_MARGIN_PX, maxCardLeft);
  const cardTop = clamp(targetCenterY - cardHeight / 2, VIEWPORT_MARGIN_PX, maxCardTop);
  const beakOffset = clamp(
    targetCenterY - cardTop,
    BEAK_INSET_PX,
    Math.max(BEAK_INSET_PX, cardHeight - BEAK_INSET_PX),
  );
  return {
    cutout,
    cardTop,
    cardLeft,
    placement,
    beakOffset,
    mobileDock,
  };
}

export function useTargetGeometry(params: UseTargetGeometryParams): TargetGeometryResult {
  const { targetId, active, isCompact, cardRef } = params;
  const [geometry, setGeometry] = useState<TargetGeometryResult>(EMPTY_GEOMETRY);

  useLayoutEffect(() => {
    if (!active || !targetId || typeof window === 'undefined' || typeof document === 'undefined') {
      setGeometry((prev) => (geometriesEqual(prev, EMPTY_GEOMETRY) ? prev : EMPTY_GEOMETRY));
      return;
    }

    let rafId: number | null = null;
    let resizeObserver: ResizeObserver | null = null;
    let observedTarget: HTMLElement | null = null;
    let observedCard: HTMLElement | null = null;

    const syncResizeTargets = (
      nextTarget: HTMLElement | null,
      nextCard: HTMLElement | null,
    ): void => {
      if (!resizeObserver) {
        return;
      }
      if (observedTarget !== nextTarget) {
        if (observedTarget) {
          resizeObserver.unobserve(observedTarget);
        }
        observedTarget = nextTarget;
        if (observedTarget) {
          resizeObserver.observe(observedTarget);
        }
      }
      if (observedCard !== nextCard) {
        if (observedCard) {
          resizeObserver.unobserve(observedCard);
        }
        observedCard = nextCard;
        if (observedCard) {
          resizeObserver.observe(observedCard);
        }
      }
    };

    const measure = (): void => {
      const targetElement = findTargetElement(targetId);
      const cardElement = cardRef.current;
      syncResizeTargets(targetElement, cardElement);

      if (!targetElement) {
        setGeometry((prev) => (geometriesEqual(prev, EMPTY_GEOMETRY) ? prev : EMPTY_GEOMETRY));
        return;
      }

      const rawRect = targetElement.getBoundingClientRect();
      if (rawRect.width <= 0 || rawRect.height <= 0) {
        setGeometry((prev) => (geometriesEqual(prev, EMPTY_GEOMETRY) ? prev : EMPTY_GEOMETRY));
        return;
      }

      const targetRect: RectBox = {
        x: rawRect.left,
        y: rawRect.top,
        width: rawRect.width,
        height: rawRect.height,
      };
      const viewport = readViewportSize();
      const rawCardRect = cardElement?.getBoundingClientRect();
      const fallbackWidth = isCompact
        ? Math.min(DEFAULT_MOBILE_CARD_MAX_WIDTH_PX, Math.max(0, viewport.width - 24))
        : Math.min(DEFAULT_DESKTOP_CARD_WIDTH_PX, Math.max(0, viewport.width - 24));
      const cardSize =
        rawCardRect && rawCardRect.width > 0 && rawCardRect.height > 0
          ? { width: rawCardRect.width, height: rawCardRect.height }
          : { width: fallbackWidth, height: DEFAULT_CARD_HEIGHT_PX };

      const layout = computeSpotlightLayout({
        targetRect,
        targetRadiusPx: readBorderRadiusPx(targetElement),
        cardSize,
        viewport,
        isCompact,
      });

      const next: TargetGeometryResult = {
        targetRect,
        layout,
        targetElement,
      };
      setGeometry((prev) => (geometriesEqual(prev, next) ? prev : next));
    };

    const scheduleMeasure = (): void => {
      if (rafId !== null) {
        return;
      }
      if (typeof window.requestAnimationFrame === 'function') {
        rafId = window.requestAnimationFrame(() => {
          rafId = null;
          measure();
        });
      } else {
        measure();
      }
    };

    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        scheduleMeasure();
      });
      if (document.body) {
        resizeObserver.observe(document.body);
      }
    }

    let mutationObserver: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined' && document.body) {
      mutationObserver = new MutationObserver((records) => {
        for (const record of records) {
          if (!isInternalOverlayNode(record.target)) {
            scheduleMeasure();
            return;
          }
        }
      });
      mutationObserver.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-onboarding-target', 'class', 'style', 'hidden'],
      });
    }

    measure();
    scheduleMeasure();

    window.addEventListener('resize', scheduleMeasure, { passive: true });
    window.addEventListener('scroll', scheduleMeasure, { capture: true, passive: true });
    const visualViewport = window.visualViewport;
    visualViewport?.addEventListener('resize', scheduleMeasure);
    visualViewport?.addEventListener('scroll', scheduleMeasure);

    return () => {
      if (rafId !== null && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId);
      }
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      window.removeEventListener('resize', scheduleMeasure);
      window.removeEventListener('scroll', scheduleMeasure, true);
      visualViewport?.removeEventListener('resize', scheduleMeasure);
      visualViewport?.removeEventListener('scroll', scheduleMeasure);
    };
  }, [active, targetId, isCompact, cardRef]);

  return active && targetId ? geometry : EMPTY_GEOMETRY;
}
