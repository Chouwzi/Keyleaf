export type RectEdges = Readonly<{
  top: number;
  right: number;
  bottom: number;
  left: number;
}>;

export type SlashMenuPlacement = Readonly<{
  left: number;
  top: number;
  maxHeight: number;
  side: 'above' | 'below';
}>;

export function resolveSlashMenuAnchor(
  editorRect: Pick<DOMRect, 'top' | 'left' | 'width' | 'height'>,
  proseRect: Pick<DOMRect, 'top' | 'left' | 'width' | 'height'> | undefined,
  frameRect: Pick<DOMRect, 'top' | 'left'>,
): RectEdges {
  const fallback = editorRect.width > 0 && editorRect.height > 0
    ? editorRect
    : proseRect && proseRect.width > 0 && proseRect.height > 0
      ? proseRect
      : frameRect;
  return {
    top: fallback.top,
    bottom: fallback.top + 1,
    left: fallback.left,
    right: fallback.left + 1,
  };
}

export function measureSlashMenuNaturalHeight(
  scrollHeight: number,
  offsetHeight: number,
  clientHeight: number,
  rectHeight: number,
): number {
  return Math.max(scrollHeight + offsetHeight - clientHeight, rectHeight);
}

export function placeSlashMenu(
  anchor: RectEdges,
  frame: Pick<RectEdges, 'top' | 'left'> & { bottom?: number; contentTop?: number },
  menu: Readonly<{ width: number; height: number }>,
  viewport: Readonly<{ width: number; height: number; left?: number; top?: number }>,
): SlashMenuPlacement {
  const margin = 12;
  const gap = 8;
  const leftEdge = viewport.left ?? 0;
  const topEdge = viewport.top ?? 0;
  const minLeft = leftEdge + margin;
  const viewportBottom = topEdge + viewport.height;
  const minTop = Math.max(topEdge, frame.top, frame.contentTop ?? frame.top) + margin;
  const bottomEdge = Math.min(viewportBottom, frame.bottom ?? viewportBottom) - margin;
  const maxLeft = Math.max(minLeft, leftEdge + viewport.width - margin - menu.width);
  const viewportLeft = Math.min(maxLeft, Math.max(minLeft, anchor.left));
  const spaceAbove = Math.max(0, Math.min(anchor.top - gap, bottomEdge) - minTop);
  const spaceBelow = Math.max(0, bottomEdge - Math.max(anchor.bottom + gap, minTop));
  const side = spaceBelow < menu.height && spaceAbove > spaceBelow ? 'above' : 'below';
  const availableHeight = side === 'above' ? spaceAbove : spaceBelow;
  const maxHeight = Math.min(menu.height, availableHeight);
  const preferredTop = side === 'above'
    ? anchor.top - gap - maxHeight
    : anchor.bottom + gap;
  const viewportTop = Math.max(
    minTop,
    Math.min(preferredTop, bottomEdge - maxHeight),
  );

  return {
    left: viewportLeft - frame.left,
    top: viewportTop - frame.top,
    maxHeight,
    side,
  };
}
