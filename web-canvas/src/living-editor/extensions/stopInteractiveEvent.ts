export function stopInteractiveNodeViewEvent({ event }: { event: Event }): boolean {
  const rawTarget = event.target;
  const element =
    rawTarget instanceof Element
      ? rawTarget
      : rawTarget instanceof Node
        ? rawTarget.parentElement
        : null;
  return Boolean(
    element?.closest(
      'button, [role="dialog"], [role="listbox"], input, textarea, [data-vn-floating="true"], [data-vn-interactive="true"]',
    ),
  );
}
