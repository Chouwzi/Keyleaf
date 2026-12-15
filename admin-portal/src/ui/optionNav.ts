import { useEffect, type RefObject } from 'react';

export function stepCircularIndex(current: number, total: number, delta: number): number {
  if (total <= 0) return 0;
  return (current + delta + total) % total;
}

export function resolveArrowOptionIndex(
  key: string,
  current: number,
  total: number,
): number | null {
  if (total <= 0) return null;
  if (key === 'ArrowRight' || key === 'ArrowDown') {
    return stepCircularIndex(current, total, 1);
  }
  if (key === 'ArrowLeft' || key === 'ArrowUp') {
    return stepCircularIndex(current, total, -1);
  }
  if (key === 'Home') return 0;
  if (key === 'End') return total - 1;
  return null;
}

export interface FloatingCoordinates {
  top: number;
  left: number;
  width: number;
  inDialog: boolean;
}

export function computeFloatingCoordinates(
  trigger: HTMLElement,
  itemCount: number,
): FloatingCoordinates {
  const box = trigger.getBoundingClientRect();
  const margin = 8;
  const maxHeight = 264;
  const width = Math.max(box.width, 160);
  const viewW = window.innerWidth || 1280;
  const viewH = window.innerHeight || 800;

  const fitsBelow = box.bottom + 4 + maxHeight <= viewH - margin;
  const estHeight = Math.min(maxHeight, itemCount * 44 + 8);
  const top =
    !fitsBelow && box.top - 4 - maxHeight > margin
      ? Math.max(margin, box.top - 4 - estHeight)
      : box.bottom + 4;
  const left = Math.min(Math.max(margin, box.left), Math.max(margin, viewW - width - margin));
  const inDialog = Boolean(trigger.closest('[role="dialog"], [role="alertdialog"]'));
  return { top, left, width, inDialog };
}

export function useFloatingDismiss(
  open: boolean,
  triggerRef: RefObject<HTMLElement | null>,
  menuRef: RefObject<HTMLElement | null>,
  onClose: (restoreFocus: boolean) => void,
): void {
  useEffect(() => {
    if (!open) return;
    menuRef.current?.focus();

    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      onClose(true);
    };

    const onOutsidePointer = (event: PointerEvent) => {
      const node = event.target as Node | null;
      if (!node) return;
      if (!triggerRef.current?.contains(node) && !menuRef.current?.contains(node)) {
        onClose(false);
      }
    };

    window.addEventListener('keydown', onKey, true);
    window.addEventListener('pointerdown', onOutsidePointer);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('pointerdown', onOutsidePointer);
    };
  }, [menuRef, onClose, open, triggerRef]);
}
