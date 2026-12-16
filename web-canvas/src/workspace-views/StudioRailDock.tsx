import { useCallback, useState, type ReactNode } from 'react';
import type { RecorderPillProps } from './RecorderPill';

const STORAGE_KEY = 'kl-studio-rail-open';

function readOpen(): boolean {
  try {
    return window.localStorage.getItem(STORAGE_KEY) !== '0';
  } catch {
    return true;
  }
}

/**
 * Shared state for the studio panel (the recording inspector rail).
 */
export function useStudioRailOpen(): readonly [boolean, (next: boolean) => void] {
  const [open, setOpenState] = useState<boolean>(readOpen);
  const setOpen = useCallback((next: boolean) => {
    setOpenState(next);
    try {
      window.localStorage.setItem(STORAGE_KEY, next ? '1' : '0');
    } catch {
      /* storage unavailable */
    }
  }, []);
  return [open, setOpen] as const;
}

export type StudioRailDockProps = Readonly<{
  open: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Retained optional for compatibility; DesktopEditDock owns the single desktop RecorderPill. */
  pill?: Omit<RecorderPillProps, 'open' | 'onOpenChange' | 'orientation' | 'defaultOpen'>;
  /** The full studio panel (status, mic/meeting, outline, tasks, Ask AI). */
  children: ReactNode;
}>;

export function StudioRailDock({ open, children }: StudioRailDockProps) {
  return (
    <div className="kl-rail-dock flex h-full shrink-0" data-open={open ? 'true' : 'false'}>
      <div
        className="kl-rail-panel"
        data-open={open ? 'true' : 'false'}
        aria-hidden={!open}
        inert={!open}
      >
        <div className="kl-rail-panel-inner">{children}</div>
      </div>
    </div>
  );
}
