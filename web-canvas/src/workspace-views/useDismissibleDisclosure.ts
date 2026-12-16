import { useEffect, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';

const MODAL_OR_FLOATING_SELECTOR = '[role="dialog"], [role="alertdialog"], [data-vn-floating="true"]';

export interface UseDismissibleDisclosureOptions {
  containerRef: RefObject<HTMLElement | null>;
  toggleBtnRef: RefObject<HTMLButtonElement | null>;
  enabled: boolean;
  resetKey?: string | null;
}

export interface DismissibleDisclosureState {
  expanded: boolean;
  setExpanded: Dispatch<SetStateAction<boolean>>;
}

/**
 * Manages an inline expandable disclosure popover with accessible dismissal:
 * - Collapses when `enabled` becomes false or `resetKey` changes.
 * - Closes on outside pointerdown or focusin.
 * - Closes on Escape (unless a modal dialog or floating layer is open) and restores focus to `toggleBtnRef`.
 */
export function useDismissibleDisclosure({
  containerRef,
  toggleBtnRef,
  enabled,
  resetKey = null,
}: UseDismissibleDisclosureOptions): DismissibleDisclosureState {
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    setExpanded(false);
  }, [resetKey]);

  useEffect(() => {
    if (!enabled) {
      setExpanded(false);
    }
  }, [enabled]);

  useEffect(() => {
    if (!expanded || !enabled) return;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && !containerRef.current?.contains(target)) {
        setExpanded(false);
      }
    };

    const handleFocusIn = (event: FocusEvent) => {
      const target = event.target as Node | null;
      if (target && !containerRef.current?.contains(target)) {
        setExpanded(false);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (document.querySelector(MODAL_OR_FLOATING_SELECTOR)) {
        return;
      }
      const focusInside = Boolean(
        document.activeElement && containerRef.current?.contains(document.activeElement),
      );
      event.preventDefault();
      setExpanded(false);
      if (focusInside) {
        toggleBtnRef.current?.focus();
      }
    };

    window.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('focusin', handleFocusIn);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('focusin', handleFocusIn);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [containerRef, enabled, expanded, toggleBtnRef]);

  return { expanded, setExpanded };
}
