import { useEffect, useRef, type RefObject } from 'react';

const TABBABLE_NODES =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), [role="combobox"]:not([disabled]), [role="switch"]:not([disabled])';

function isVisibleTabbable(node: HTMLElement): boolean {
  if (node.hasAttribute('disabled') || node.getAttribute('aria-disabled') === 'true') {
    return false;
  }
  return node === document.activeElement || node.offsetParent !== null || node.getClientRects().length > 0;
}

export function listTabbableNodes(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(TABBABLE_NODES)).filter(isVisibleTabbable);
}

function isTopOverlay(panel: HTMLElement | null): boolean {
  if (!panel) return false;
  const openLayers = document.querySelectorAll('[role="alertdialog"], [role="dialog"][aria-modal="true"]');
  return openLayers.length === 0 || openLayers[openLayers.length - 1] === panel;
}

export interface OverlayKeyboardOptions {
  open: boolean;
  panelRef: RefObject<HTMLElement | null>;
  initialFocusRef?: RefObject<HTMLElement | null>;
  respectFloating?: boolean;
  onDismiss: () => void;
}

/**
 * Manages initial focus, focus restoration on close, Escape dismissal for the topmost modal,
 * and Tab-key containment within an overlay panel.
 */
export function useOverlayFocus({
  open,
  panelRef,
  initialFocusRef,
  respectFloating = true,
  onDismiss,
}: OverlayKeyboardOptions): void {
  const openerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) {
      openerRef.current = null;
      return;
    }

    const active = document.activeElement;
    openerRef.current =
      active instanceof HTMLElement && active !== document.body && active !== document.documentElement
        ? active
        : null;

    const panel = panelRef.current;
    if (panel) {
      const initialTarget = initialFocusRef?.current ?? listTabbableNodes(panel)[0] ?? panel;
      initialTarget.focus();
    }

    const onKeyDown = (event: KeyboardEvent) => {
      const currentPanel = panelRef.current;
      if (!currentPanel || !isTopOverlay(currentPanel)) return;

      if (event.key === 'Escape') {
        if (respectFloating && document.querySelector('[data-kl-floating="true"], [role="listbox"]')) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        onDismiss();
        return;
      }

      if (event.key !== 'Tab') return;
      const items = listTabbableNodes(currentPanel);
      if (items.length === 0) {
        event.preventDefault();
        currentPanel.focus();
        return;
      }

      const activeNode = document.activeElement as HTMLElement | null;
      const inside = Boolean(activeNode && currentPanel.contains(activeNode));
      const boundary = event.shiftKey ? items[0] : items[items.length - 1];
      const wrapTarget = event.shiftKey ? items[items.length - 1] : items[0];
      if (!inside || activeNode === boundary) {
        event.preventDefault();
        wrapTarget?.focus();
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      const returnNode = openerRef.current;
      openerRef.current = null;
      if (returnNode?.isConnected) {
        requestAnimationFrame(() => {
          if (returnNode.isConnected) returnNode.focus();
        });
      }
    };
  }, [initialFocusRef, onDismiss, open, panelRef, respectFloating]);
}

let activeScrollLocks = 0;
let savedBodyOverflow: string | null = null;

/**
 * Ref-counted body scroll lock for modals and slide-over drawers so nested overlays
 * never scroll the background page or prematurely unlock on close.
 */
export function useBodyScrollLock(locked: boolean): void {
  useEffect(() => {
    if (!locked || typeof document === 'undefined') return;
    if (activeScrollLocks === 0) {
      savedBodyOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
    }
    activeScrollLocks += 1;
    return () => {
      activeScrollLocks = Math.max(0, activeScrollLocks - 1);
      if (activeScrollLocks === 0 && typeof document !== 'undefined') {
        document.body.style.overflow = savedBodyOverflow ?? '';
        savedBodyOverflow = null;
      }
    };
  }, [locked]);
}
