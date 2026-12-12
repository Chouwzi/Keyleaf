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

export function placeSlashMenu(
  anchor: RectEdges,
  frame: Pick<RectEdges, 'top' | 'left'> & Partial<Pick<RectEdges, 'bottom'>>,
  menu: Readonly<{ width: number; height: number }>,
  viewport: Readonly<{ width: number; height: number; left?: number; top?: number }>,
): SlashMenuPlacement {
  const margin = 12;
  const gap = 8;
  const leftEdge = viewport.left ?? 0;
  const topEdge = viewport.top ?? 0;
  const minLeft = leftEdge + margin;
  const viewportBottom = topEdge + viewport.height;
  const minTop = Math.max(topEdge, frame.top) + margin;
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
