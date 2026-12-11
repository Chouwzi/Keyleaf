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
  frame: Pick<RectEdges, 'top' | 'left'>,
  menu: Readonly<{ width: number; height: number }>,
  viewport: Readonly<{ width: number; height: number }>,
): SlashMenuPlacement {
  const margin = 12;
  const gap = 8;
  const maxLeft = Math.max(margin, viewport.width - margin - menu.width);
  const viewportLeft = Math.min(maxLeft, Math.max(margin, anchor.left));
  const spaceAbove = Math.max(0, anchor.top - margin - gap);
  const spaceBelow = Math.max(0, viewport.height - margin - anchor.bottom - gap);
  const side = spaceBelow < menu.height && spaceAbove > spaceBelow ? 'above' : 'below';
  const availableHeight = side === 'above' ? spaceAbove : spaceBelow;
  const maxHeight = Math.min(menu.height, availableHeight);
  const preferredTop = side === 'above'
    ? anchor.top - gap - maxHeight
    : anchor.bottom + gap;
  const viewportTop = Math.max(
    margin,
    Math.min(preferredTop, viewport.height - margin - maxHeight),
  );

  return {
    left: viewportLeft - frame.left,
    top: viewportTop - frame.top,
    maxHeight,
    side,
  };
}
