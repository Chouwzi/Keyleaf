import { useEffect, useRef } from 'react';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
  '[role="slider"]:not([aria-disabled="true"])',
  '[role="combobox"]:not([disabled])',
].join(', ');

export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const nodes = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return nodes.filter((el) => {
    if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') {
      return false;
    }
    return el.getClientRects().length > 0 || el.offsetParent !== null || el === document.activeElement;
  });
}

export function trapTabKey(event: KeyboardEvent, container: HTMLElement): void {
  if (event.key !== 'Tab') return;
  const focusables = getFocusableElements(container);
  if (focusables.length === 0) {
    event.preventDefault();
    container.focus();
    return;
  }
  const first = focusables[0]!;
  const last = focusables[focusables.length - 1]!;
  const active = document.activeElement as HTMLElement | null;

  if (event.shiftKey) {
    if (!active || active === first || !container.contains(active)) {
      event.preventDefault();
      last.focus();
    }
  } else if (!active || active === last || !container.contains(active)) {
    event.preventDefault();
    first.focus();
  }
}

let restoringFocusDepth = 0;

export function isProgrammaticFocusRestoreActive(): boolean {
  return restoringFocusDepth > 0;
}

export function useFocusRestore(isOpen: boolean): void {
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const restoreRafRef = useRef<number | null>(null);

  useEffect(() => {
    if (isOpen) {
      if (restoreRafRef.current !== null) {
        cancelAnimationFrame(restoreRafRef.current);
        restoreRafRef.current = null;
      }
      if (!previousFocusRef.current) {
        const active = document.activeElement;
        previousFocusRef.current =
          active instanceof HTMLElement &&
          active !== document.body &&
          active !== document.documentElement
            ? active
            : null;
      }
      return () => {
        const target = previousFocusRef.current;
        restoreRafRef.current = requestAnimationFrame(() => {
          restoreRafRef.current = null;
          previousFocusRef.current = null;
          if (!target || !target.isConnected) return;
          const activeModals = document.querySelectorAll(
            '[role="alertdialog"], [role="dialog"][aria-modal="true"]',
          );
          const topModal =
            activeModals.length > 0 ? activeModals[activeModals.length - 1] : null;
          if (topModal) {
            const activeEl = document.activeElement;
            if (
              (activeEl instanceof HTMLElement && topModal.contains(activeEl)) ||
              !topModal.contains(target)
            ) {
              return;
            }
          }
          restoringFocusDepth += 1;
          try {
            target.focus();
          } finally {
            restoringFocusDepth = Math.max(0, restoringFocusDepth - 1);
          }
        });
      };
    }
    previousFocusRef.current = null;
    return undefined;
  }, [isOpen]);
}
